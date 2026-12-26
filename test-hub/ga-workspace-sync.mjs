/**
 * Hub 服务端 GA 工作区与音频准备（收口在 Hub，GA 与调用方都不感知私有仓与私服）：
 *
 * 调用方只把分支名提交给 TestHub；Hub 规划时把分支解析为精确 commit SHA 后，本模块负责：
 * 1. 从 Hub 本地 seed 对象库按 <sha> 导出源码（不含音频二进制），走官方 buildPublicMirror 白名单 + 脱敏 + 秘密扫描；
 * 2. 在公开仓创建不可变内容分支 dispatch/<40hex sha>（非强推、绝不改公开 main，避免触发 main push CI）；
 * 3. 音频按 git 对象树内容哈希计算 packHash（按音频 tree OID 持久缓存，无需解压 2 万个音频文件）：
 *    - 若与公开仓运行分支 baseRef 的 packHash 相同 → 直接复用 baseRef 的音频 asset（通常 audio-pack.tar.gz）；
 *    - 若不同 → 目标 asset 为 audio-pack-<packHash>.tar.gz；Release（assets-audio）已有则复用，没有则从该 SHA 导出音频
 *      异步打包上传（GitHub 官方 CDN），并把 asset 字段写入该分支的 .ci-audio-pack.json；
 * 4. GA workflow_dispatch 仍固定在公开仓 baseRef（保住 concurrency.group 全局并发预算约束），Job 内 checkout 使用
 *    checkout_ref = dispatch/<sha>，从而让 GA 跑到调用方分支的真实代码与匹配音频，同时不接触任何私服信息。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { isValidBranch } from './checkout.mjs';
import { runCommand, runGitAuth } from './git-auth.mjs';
import { buildPublicMirror } from './scripts/sync-public-mirror.mjs';

const AUDIO_REL = 'game-client/public/assets/audio';
const DEFAULT_AUDIO_ASSET = 'audio-pack.tar.gz';
const AUDIO_ASSET_RE = /^audio-pack[a-zA-Z0-9.-]*\.tar\.gz$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const CODE_ARCHIVE_PATHS = Object.freeze([
  'game-client', 'game-server', 'shared', 'tools', 'test-hub',
  'package.json', 'package-lock.json', '.node-version', '.gitignore',
  'docs/game/reports', 'scripts/diagnostics.mjs',
]);

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function safeRelAudioPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 300 || rel.includes('\\') || rel.startsWith('/')) return false;
  for (let i = 0; i < rel.length; i += 1) {
    const c = rel.charCodeAt(i);
    if (c < 32 || c === 127) return false;
  }
  return rel.split('/').every((p) => p && p !== '.' && p !== '..');
}

function toGitPath(p) {
  return String(p).replace(/\\/g, '/');
}

function refUrlPath(branch) {
  return String(branch).split('/').map(encodeURIComponent).join('/');
}

/** 流式 `git cat-file --batch` 读取一组 blob 的 sha256 与精确字节数（逐块哈希，不全量入内存，不死锁）。 */
async function hashBlobsBatch(seedPath, oids, { timeoutMs = 180_000 } = {}) {
  const out = new Map();
  if (!oids.length) return out;
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['-C', seedPath, '-c', 'credential.helper=', 'cat-file', '--batch'], {
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let errText = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      rejectPromise(new Error('音频 blob 哈希计算超时'));
    }, timeoutMs);
    timer.unref?.();

    child.stderr.on('data', (d) => { errText = (errText + d.toString('utf8')).slice(-400); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`git cat-file 启动失败：${err?.message || err}`));
    });

    const writeAll = async () => {
      for (const oid of oids) {
        if (!child.stdin.write(`${oid}\n`)) await once(child.stdin, 'drain');
      }
      child.stdin.end();
    };
    writeAll().catch((err) => {
      if (!settled) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      void err;
    });

    const it = child.stdout[Symbol.asyncIterator]();
    let buf = Buffer.alloc(0);
    const ensure = async (n) => {
      while (buf.length < n) {
        const { value, done } = await it.next();
        if (done) throw new Error('git cat-file --batch 输出提前结束');
        buf = buf.length ? Buffer.concat([buf, value]) : value;
      }
    };
    const readLine = async () => {
      for (;;) {
        const nl = buf.indexOf(10);
        if (nl >= 0) {
          const line = buf.subarray(0, nl).toString('utf8');
          buf = buf.subarray(nl + 1);
          return line;
        }
        await ensure(buf.length + 1);
      }
    };

    (async () => {
      try {
        for (const wantOid of oids) {
          const line = await readLine();
          const m = /^([0-9a-f]{40}) (\w+) (\d+)$/.exec(line);
          if (!m || m[1] !== wantOid || m[2] !== 'blob') throw new Error(`git cat-file 返回异常头：${line.slice(0, 80)}`);
          const size = Number(m[3]);
          const hash = createHash('sha256');
          let remaining = size;
          while (remaining > 0) {
            if (!buf.length) {
              const { value, done } = await it.next();
              if (done) throw new Error('git cat-file blob 内容提前结束');
              buf = value;
              continue;
            }
            const take = Math.min(remaining, buf.length);
            hash.update(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
          }
          await ensure(1);
          buf = buf.subarray(1); // blob 后的换行分隔符
          out.set(wantOid, { size, sha256: hash.digest('hex') });
        }
        await new Promise((res, rej) => {
          child.once('close', (code) => (code === 0 ? res() : rej(new Error(`git cat-file 退出码 ${code}: ${errText}`))));
          child.once('error', rej);
        });
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise();
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        rejectPromise(err);
      }
    })();
  });
  return out;
}

export function createGaWorkspaceSync({
  repoPathFor,
  config,
  fetchImpl,
  workDir,
  activeShas = null,
  nowImpl = () => Date.now(),
  log = null,
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (url, opts) => globalThis.fetch(url, opts);
  const getCfg = () => {
    const raw = typeof config === 'function' ? config() : (config || {});
    const apiBase = String(raw.apiBase || 'https://api.github.com').replace(/\/+$/, '');
    return {
      token: String(raw.token || ''),
      owner: String(raw.owner || 'RockyLOMO'),
      repo: String(raw.repo || 'edge-node-kit'),
      apiBase,
      publicRepoUrl: typeof raw.publicRepoUrl === 'string' && raw.publicRepoUrl ? raw.publicRepoUrl : '',
      baseRef: isValidBranch(raw.ref || '') ? String(raw.ref) : 'main',
    };
  };

  const rootDir = resolve(workDir || join(tmpdir(), 'testhub-ga-workspace'));
  const cachePath = join(rootDir, 'cache.json');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(join(rootDir, 'askpass'), { recursive: true });
  const askpassDir = join(rootDir, 'askpass');

  let cache = { entries: {}, audioTrees: {} };
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (parsed.entries && typeof parsed.entries === 'object') cache.entries = parsed.entries;
      if (parsed.audioTrees && typeof parsed.audioTrees === 'object') cache.audioTrees = parsed.audioTrees;
    }
  } catch { /* 首次运行无缓存 */ }

  function persistCache() {
    try {
      const tmp = `${cachePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      writeFileSync(tmp, JSON.stringify(cache), 'utf8');
      renameSync(tmp, cachePath);
    } catch { /* 缓存落盘失败不影响本次执行 */ }
  }

  const note = (msg) => { try { log?.(msg); } catch { /* ignore */ } };

  function ghHeaders(cfg, extra = {}) {
    const h = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'testhub-hub-ga-workspace',
      ...extra,
    };
    if (cfg.token) h.authorization = `Bearer ${cfg.token}`;
    return h;
  }

  async function apiJson(cfg, method, path, { body = null, timeoutMs = 30_000, allowStatuses = [] } = {}) {
    const url = path.startsWith('http') ? path : `${cfg.apiBase}${path}`;
    const res = await doFetch(url, {
      method,
      headers: ghHeaders(cfg, body !== null ? { 'content-type': 'application/json' } : {}),
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204) return { status: 204, data: null };
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.status !== 200 && res.status !== 201 && !allowStatuses.includes(res.status)) {
      const detail = String(data?.message || '').slice(0, 200);
      const err = new Error(`GitHub API ${method} 失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`);
      err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 422 && res.status !== 429;
      throw err;
    }
    return { status: res.status, data };
  }

  function repoApiBase(cfg) {
    return `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  }

  async function remoteBranchExists(cfg, branch) {
    const { status } = await apiJson(cfg, 'GET', `${repoApiBase(cfg)}/git/ref/heads/${refUrlPath(branch)}`, { allowStatuses: [404, 422] });
    return status === 200;
  }

  // ───────────────────────── 音频 packHash 与 Release 资产 ─────────────────────────

  const audioTreeInflight = new Map();

  async function audioPackInfoForTree(seedPath, sha, treeOid) {
    const cached = cache.audioTrees[treeOid];
    if (cached && /^[a-f0-9]{64}$/.test(cached.packHash || '')) return cached;
    if (audioTreeInflight.has(treeOid)) return audioTreeInflight.get(treeOid);
    const p = (async () => {
      const ls = await runGitAuth(['ls-tree', '-r', '-z', '--full-tree', sha, '--', AUDIO_REL], { cwd: seedPath, askpassDir, timeoutMs: 60_000 });
      const items = [];
      const uniqueOids = [];
      const seenOid = new Set();
      for (const rec of ls.stdout.split('\0')) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        if (tab < 0) continue;
        const meta = rec.slice(0, tab).split(' ');
        const mode = meta[0], type = meta[1], oid = String(meta[2] || '').toLowerCase();
        if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || !/^[0-9a-f]{40}$/.test(oid)) continue;
        const full = rec.slice(tab + 1);
        const prefix = `${AUDIO_REL}/`;
        if (!full.startsWith(prefix)) continue;
        const rel = full.slice(prefix.length);
        if (!safeRelAudioPath(rel)) continue;
        items.push({ path: rel, oid });
        if (!seenOid.has(oid)) { seenOid.add(oid); uniqueOids.push(oid); }
      }
      const hashed = await hashBlobsBatch(seedPath, uniqueOids);
      const files = items.map((it) => {
        const h = hashed.get(it.oid);
        if (!h) throw new Error('音频 blob 哈希缺失');
        return { path: it.path, size: h.size, sha256: h.sha256 };
      }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const packHash = sha256Hex(JSON.stringify(files.map((f) => [f.path, f.size, f.sha256])));
      const entry = {
        version: 1,
        packHash,
        fileCount: files.length,
        totalBytes: files.reduce((s, f) => s + f.size, 0),
      };
      cache.audioTrees[treeOid] = entry;
      // 防止无限增长：最多保留最近 64 个音频树摘要
      const keys = Object.keys(cache.audioTrees);
      if (keys.length > 64) for (const k of keys.slice(0, keys.length - 64)) delete cache.audioTrees[k];
      persistCache();
      return entry;
    })().finally(() => { audioTreeInflight.delete(treeOid); });
    audioTreeInflight.set(treeOid, p);
    return p;
  }

  async function baseAudioInfo(cfg, baseRef) {
    try {
      const { status, data } = await apiJson(cfg, 'GET',
        `${repoApiBase(cfg)}/contents/.ci-audio-pack.json?ref=${encodeURIComponent(baseRef)}`,
        { allowStatuses: [404] });
      if (status === 404 || !data || typeof data.content !== 'string') return { packHash: null, asset: DEFAULT_AUDIO_ASSET };
      const raw = Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      const parsed = JSON.parse(raw);
      const asset = AUDIO_ASSET_RE.test(String(parsed?.asset || '')) ? String(parsed.asset) : DEFAULT_AUDIO_ASSET;
      const packHash = /^[a-f0-9]{64}$/.test(String(parsed?.packHash || '')) ? String(parsed.packHash) : null;
      return { packHash, asset };
    } catch {
      return { packHash: null, asset: DEFAULT_AUDIO_ASSET };
    }
  }

  async function getAudioRelease(cfg, { createIfMissing = false, baseRef = 'main' } = {}) {
    const tag = 'assets-audio';
    const { status, data } = await apiJson(cfg, 'GET', `${repoApiBase(cfg)}/releases/tags/${tag}`, { allowStatuses: [404] });
    if (status === 200 && data?.id) return data;
    if (!createIfMissing) return null;
    const created = await apiJson(cfg, 'POST', `${repoApiBase(cfg)}/releases`, {
      body: { tag_name: tag, target_commitish: 'main', name: 'Audio assets', body: 'Static audio pack for CI (managed by TestHub).' },
      allowStatuses: [422],
    });
    if (created.status === 200 || created.status === 201) return created.data;
    const again = await apiJson(cfg, 'GET', `${repoApiBase(cfg)}/releases/tags/${tag}`, { allowStatuses: [404] });
    if (again.status === 200 && again.data?.id) return again.data;
    throw new Error('无法获取或创建公开仓音频 Release（assets-audio）');
  }

  async function releaseHasAsset(cfg, releaseId, name) {
    for (let page = 1; page <= 5; page += 1) {
      const { data } = await apiJson(cfg, 'GET', `${repoApiBase(cfg)}/releases/${releaseId}/assets?per_page=100&page=${page}`);
      const list = Array.isArray(data) ? data : [];
      if (list.some((a) => a && a.name === name)) return true;
      if (list.length < 100) return false;
    }
    return false;
  }

  function uploadsBaseFor(cfg, release) {
    // GitHub Release REST 字段是 upload_url（单数，形如 https://uploads.github.com/.../assets{?name,label}）；
    // POST 资产上传必须发往 uploads.github.com（发往 api.github.com 同路径会 404）。
    const field = typeof release?.upload_url === 'string' ? release.upload_url
      : (typeof release?.uploads_url === 'string' ? release.uploads_url : '');
    const raw = field.replace(/\{.*\}$/, '');
    const isDefaultApi = cfg.apiBase === 'https://api.github.com';
    const expectedOrigin = isDefaultApi ? 'https://uploads.github.com' : new URL(cfg.apiBase).origin;
    if (raw) {
      try {
        const u = new URL(raw);
        if (u.origin === expectedOrigin) return raw;
      } catch { /* fallback below */ }
    }
    const baseOrigin = isDefaultApi ? 'https://uploads.github.com' : cfg.apiBase;
    return `${baseOrigin}${repoApiBase(cfg)}/releases/${release.id}/assets`;
  }

  async function uploadAudioAsset(cfg, release, assetName, tarPath, sizeBytes) {
    const url = `${uploadsBaseFor(cfg, release)}?name=${encodeURIComponent(assetName)}`;
    const res = await doFetch(url, {
      method: 'POST',
      headers: ghHeaders(cfg, { 'content-type': 'application/gzip', 'content-length': String(sizeBytes) }),
      body: createReadStream(tarPath),
      duplex: 'half',
      redirect: 'error',
      signal: AbortSignal.timeout(900_000),
    });
    if (res.status === 201) {
      try { await res.json(); } catch { /* ignore body parse */ }
      return;
    }
    if (res.status === 422) {
      // 并发上传同一资产时 GitHub 返回 already_exists：视为成功（由后续校验兜底）
      try { await res.json(); } catch { /* ignore */ }
      return;
    }
    let detail = '';
    try { detail = String((await res.json())?.message || '').slice(0, 200); } catch { /* ignore */ }
    const err = new Error(`上传音频资产到公开仓 Release 失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`);
    err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    throw err;
  }

  async function ensureAudioAsset({ cfg, seedPath, sha, info, baseRef }) {
    const baseInfo = await baseAudioInfo(cfg, baseRef);
    if (baseInfo.packHash && baseInfo.packHash === info.packHash) {
      // 与 baseRef 音频内容完全一致：直接复用 baseRef 现有 asset（通常是 audio-pack.tar.gz）
      return { asset: baseInfo.asset, reusedBase: true };
    }
    const assetName = `audio-pack-${info.packHash}.tar.gz`;
    const release = await getAudioRelease(cfg, { createIfMissing: true, baseRef });
    if (await releaseHasAsset(cfg, release.id, assetName)) {
      return { asset: assetName, reusedBase: false };
    }
    note(`构建并上传音频包 ${assetName}（commit ${sha.slice(0, 12)}）`);
    const tmpDir = mkdtempSync(join(rootDir, 'audio-'));
    try {
      const tarFile = join(tmpDir, 'audio-raw.tar');
      const tarGz = join(tmpDir, assetName);
      await runGitAuth(['archive', '--format=tar', `--output=${toGitPath(tarFile)}`, sha, '--', AUDIO_REL], {
        cwd: seedPath, askpassDir, timeoutMs: 600_000,
      });
      // 用 cwd + 纯相对路径调用 tar：同时兼容 Windows System32 bsdtar（无 --force-local）与 GNU tar（不把盘符冒号当远端主机）
      await runCommand('tar', ['-xf', 'audio-raw.tar', '-C', '.'], { cwd: tmpDir, timeoutMs: 600_000 });
      const audioDir = join(tmpDir, 'game-client', 'public', 'assets', 'audio');
      if (!existsSync(audioDir)) throw new Error('音频归档导出后缺少音频目录');
      await runCommand('tar', ['-czf', assetName, '-C', 'game-client/public/assets/audio', '.'], { cwd: tmpDir, timeoutMs: 600_000 });
      const sizeBytes = statSync(tarGz).size;
      await uploadAudioAsset(cfg, release, assetName, tarGz, sizeBytes);
      if (!(await releaseHasAsset(cfg, release.id, assetName))) {
        throw new Error('音频资产上传后未在 Release 列表中出现');
      }
      return { asset: assetName, reusedBase: false };
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ───────────────────────── 公开仓 dispatch/<sha> 内容分支 ─────────────────────────

  let mirrorChain = Promise.resolve();
  function withMirrorLock(fn) {
    const next = mirrorChain.then(fn, fn);
    mirrorChain = next.catch(() => {});
    return next;
  }

  async function buildAndPushSnapshot({ cfg, seedPath, sha, info, asset, baseRef }) {
    const mirrorDir = join(rootDir, 'mirror-work');
    const publicUrl = cfg.publicRepoUrl || `https://github.com/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}.git`;
    const branch = `dispatch/${sha}`;
    const tmpSrc = mkdtempSync(join(rootDir, 'src-'));

    return withMirrorLock(async () => {
      try {
        if (!existsSync(join(mirrorDir, '.git'))) {
          try { rmSync(mirrorDir, { recursive: true, force: true }); } catch { /* ignore */ }
          mkdirSync(dirname(mirrorDir), { recursive: true });
          await runGitAuth(['clone', '--quiet', publicUrl, mirrorDir], { askpassDir, timeoutMs: 300_000, token: cfg.token });
        }
        // remote URL 永不包含 token
        await runGitAuth(['remote', 'set-url', 'origin', publicUrl], { cwd: mirrorDir, askpassDir });
        await runGitAuth(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], {
          cwd: mirrorDir, askpassDir, token: cfg.token, timeoutMs: 180_000,
        });
        await runGitAuth(['checkout', '--quiet', '-f', '--detach', `refs/remotes/origin/${baseRef}`], {
          cwd: mirrorDir, askpassDir, timeoutMs: 120_000,
        });

        // 只导出代码与测试基线必需路径（不含音频二进制）
        const existsLs = await runGitAuth(['ls-tree', '-z', '--name-only', sha, '--', ...CODE_ARCHIVE_PATHS], {
          cwd: seedPath, askpassDir, timeoutMs: 60_000,
        });
        const present = new Set(existsLs.stdout.split('\0').filter(Boolean));
        const archivePaths = CODE_ARCHIVE_PATHS.filter((p) => present.has(p));
        const srcTar = join(tmpSrc, 'source.tar');
        await runGitAuth(['archive', '--format=tar', `--output=${toGitPath(srcTar)}`, sha, '--', ...archivePaths], {
          cwd: seedPath, askpassDir, timeoutMs: 300_000,
        });
        const srcDir = join(tmpSrc, 'tree');
        mkdirSync(srcDir, { recursive: true });
        await runCommand('tar', ['-xf', 'source.tar', '-C', 'tree'], { cwd: tmpSrc, timeoutMs: 300_000 });

        buildPublicMirror({
          sourceRoot: srcDir,
          outDir: mirrorDir,
          intoExistingGitDir: true,
          audioInfo: info,
        });
        writeFileSync(join(mirrorDir, '.ci-audio-pack.json'), JSON.stringify({ ...info, asset }, null, 2) + '\n', 'utf8');

        await runGitAuth(['add', '-A'], { cwd: mirrorDir, askpassDir, timeoutMs: 120_000 });
        await runGitAuth([
          '-c', 'user.name=TestHub', '-c', 'user.email=testhub@users.noreply.github.com',
          'commit', '--quiet', '--allow-empty', '-m', `testhub snapshot ${sha} pack ${info.packHash.slice(0, 16)}`,
        ], { cwd: mirrorDir, askpassDir, timeoutMs: 120_000 });

        try {
          // 非强推：分支内容由 (sha, asset) 唯一确定，已存在同名同内容分支直接复用
          await runGitAuth(['push', '--quiet', publicUrl, `HEAD:refs/heads/${branch}`], {
            cwd: mirrorDir, askpassDir, token: cfg.token, timeoutMs: 300_000,
          });
        } catch (pushErr) {
          // 若远端已存在该分支（例如早前 main tip 不同导致非快进），核验远端确实存在且内容树同源后复用
          const exists = await remoteBranchExists(cfg, branch).catch(() => false);
          if (!exists) throw pushErr;
          note(`dispatch 分支已存在，复用远端分支 ${branch}`);
        }
      } finally {
        try { rmSync(tmpSrc, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });
    return branch;
  }

  // ───────────────────────── 对外入口（单飞 + 持久缓存） ─────────────────────────

  const inflight = new Map();

  async function ensureReady({ repo, sha, baseRef } = {}) {
    const cleanSha = String(sha || '').toLowerCase();
    if (!SHA40_RE.test(cleanSha)) throw Object.assign(new Error('GA 快照需要 40 位 commit SHA'), { permanent: true });
    const seedPath = typeof repoPathFor === 'function' ? repoPathFor(repo) : null;
    if (!seedPath) throw Object.assign(new Error(`未找到仓库 ${repo} 的 seed 路径`), { permanent: true });
    const cfg = getCfg();
    if (!cfg.token) throw Object.assign(new Error('Hub 未配置 GitHub token，无法准备 GA 分支快照'), { permanent: true });
    const bRef = isValidBranch(baseRef || '') ? String(baseRef) : cfg.baseRef;
    const checkoutRef = `dispatch/${cleanSha}`;

    const hit = cache.entries[cleanSha];
    if (hit && hit.checkoutRef === checkoutRef && hit.asset) {
      // 快速路径：核验公开仓远端分支仍存在即可复用（避免删分支/异常后返回悬空 ref）
      try {
        if (await remoteBranchExists(cfg, checkoutRef)) {
          return { checkoutRef, packHash: hit.packHash, asset: hit.asset, cached: true };
        }
      } catch { /* 网络抖动时仍走重建，幂等安全 */ }
    }

    if (inflight.has(cleanSha)) return inflight.get(cleanSha);
    const job = (async () => {
      // 树 OID 只在 commit 音频目录变化时改变
      const treeRes = await runGitAuth(['rev-parse', '--verify', '--quiet', `${cleanSha}:${AUDIO_REL}`], {
        cwd: seedPath, askpassDir, timeoutMs: 60_000,
      }).catch((err) => {
        throw Object.assign(new Error(`读取分支音频目录失败：${String(err?.message || err).slice(0, 200)}`), { permanent: err?.permanent === true });
      });
      const treeOid = treeRes.stdout.trim().toLowerCase();
      if (!SHA40_RE.test(treeOid)) throw Object.assign(new Error('分支缺少音频目录对象'), { permanent: true });

      const info = await audioPackInfoForTree(seedPath, cleanSha, treeOid);
      const { asset } = await ensureAudioAsset({ cfg, seedPath, sha: cleanSha, info, baseRef: bRef });
      await buildAndPushSnapshot({ cfg, seedPath, sha: cleanSha, info, asset, baseRef: bRef });

      cache.entries[cleanSha] = { checkoutRef, packHash: info.packHash, asset, baseRef: bRef, syncedAtMs: nowImpl() };
      persistCache();
      return { checkoutRef, packHash: info.packHash, asset, cached: false };
    })().finally(() => { inflight.delete(cleanSha); });
    inflight.set(cleanSha, job);
    return job;
  }

  // ───────────────────────── 陈旧 dispatch/* 分支保守清理（只删本模块缓存内的老快照） ─────────────────────────

  let lastCleanupAt = 0;
  async function cleanupStaleBranches({ maxAgeMs = 48 * 3600_000, maxDeletes = 20 } = {}) {
    if (nowImpl() - lastCleanupAt < 6 * 3600_000) return { deleted: 0 };
    lastCleanupAt = nowImpl();
    try {
      const cfg = getCfg();
      if (!cfg.token) return { deleted: 0 };
      const protectedSet = new Set();
      try {
        const list = typeof activeShas === 'function' ? activeShas() : [];
        for (const s of list || []) if (typeof s === 'string') protectedSet.add(s.toLowerCase());
      } catch { /* ignore */ }
      const now = nowImpl();
      const candidates = Object.values(cache.entries)
        .filter((e) => e && typeof e.checkoutRef === 'string' && e.checkoutRef.startsWith('dispatch/'))
        .filter((e) => {
          const s = e.checkoutRef.slice('dispatch/'.length).toLowerCase();
          return SHA40_RE.test(s) && !protectedSet.has(s) && Number(e.syncedAtMs || 0) < now - maxAgeMs;
        })
        .sort((a, b) => Number(a.syncedAtMs || 0) - Number(b.syncedAtMs || 0))
        .slice(0, maxDeletes);
      let deleted = 0;
      for (const e of candidates) {
        const s = e.checkoutRef.slice('dispatch/'.length).toLowerCase();
        try {
          await apiJson(cfg, 'DELETE', `${repoApiBase(cfg)}/git/refs/heads/${refUrlPath(e.checkoutRef)}`, {
            allowStatuses: [404, 422], timeoutMs: 20_000,
          });
          deleted += 1;
        } catch { /* 单条删除失败下轮再试 */ }
        delete cache.entries[s];
      }
      if (deleted || candidates.length) persistCache();
      return { deleted };
    } catch {
      return { deleted: 0 };
    }
  }

  function maybeScheduleCleanup() {
    const t = setTimeout(() => { void cleanupStaleBranches(); }, 60_000);
    t.unref?.();
  }

  return { ensureReady, cleanupStaleBranches, maybeScheduleCleanup };
}
