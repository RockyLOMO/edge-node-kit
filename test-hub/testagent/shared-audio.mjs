/**
 * TestAgent 物理机共享音频缓存（按需从 TestHub Hub 增量下载，整机只存一份内容寻址 blob）。
 *
 * - 只连本机已配置的 Hub（config.url + agent Bearer token），不访问任何外部源；
 * - 目录布局（均在 config.dir 内）：
 *   shared-assets/blobs/<gitBlobSha1>   不可变内容寻址文件（落盘前流式校验 git blob sha1 与字节数）
 *   shared-assets/trees/<commitSha>/    某 commit 对应的目录树（文件是指向 blobs/ 的硬链接，零额外磁盘占用）
 * - 多个并发 slot 共用同一进程内串行队列；返回 treeDir 供 checkout 通过 junction 接入并 sparse 跳过 git 音频落盘；
 * - 仅使用 Node 内置模块，绝不触碰 Hub 专属模块（D4 守卫）。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, renameSync, rmSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { withLoopbackNoProxy } from '../../tools/playwright/no-proxy.mjs';

const AUDIO_REL = 'game-client/public/assets/audio';
const MAX_FILES = 200_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 20_000;
const BLOB_TIMEOUT_MS = 60_000;
const DOWNLOAD_CONCURRENCY = 8;
const SAFE_REPO_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;

// 每台机器（同一进程内）串行同步，避免 8 个 slot 同时重复拉同一批文件
let syncQueue = Promise.resolve();

function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 300 || rel.includes('\\') || rel.startsWith('/')) {
    throw new Error('audio manifest path invalid');
  }
  for (const ch of rel) {
    const c = ch.charCodeAt(0);
    if (c < 32 || c === 127) throw new Error('audio manifest path has control char');
  }
  const parts = rel.split('/');
  for (const part of parts) if (!part || part === '.' || part === '..') throw new Error('audio manifest path segment invalid');
  return rel;
}

function assertInside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  const rel = relative(r, t);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('audio cache path escapes root');
  return t;
}

function validateManifest(body, expectedSha) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.files)) throw new Error('invalid audio manifest');
  if (body.files.length > MAX_FILES) throw new Error('audio manifest too many files');
  const out = [];
  const seen = new Set();
  for (const raw of body.files) {
    if (!raw || typeof raw !== 'object') continue;
    const rel = assertSafeRelPath(raw.path);
    const size = Number(raw.size);
    const oid = String(raw.sha1 || '').toLowerCase();
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error('audio manifest size invalid');
    if (!HEX40_RE.test(oid)) throw new Error('audio manifest sha1 invalid');
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push({ path: rel, size, sha1: oid });
  }
  const sha = String(body.sha || expectedSha).toLowerCase();
  if (!HEX40_RE.test(sha)) throw new Error('audio manifest sha invalid');
  return { sha, files: out };
}

function combineSignal(signal, timeoutMs) {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}

function hubBase(config) {
  const raw = typeof config?.url === 'string' ? config.url : '';
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('invalid hub url');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

async function fetchManifest({ base, token, repo, sha, signal, fetchImpl }) {
  const url = `${base}/v1/assets/audio-manifest?repo=${encodeURIComponent(repo)}&sha=${sha}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'manual',
    signal: combineSignal(signal, MANIFEST_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) throw new Error(`audio manifest redirect refused (${res.status})`);
  if (!res.ok) throw new Error(`audio manifest HTTP ${res.status}`);
  return validateManifest(await res.json(), sha);
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const n = writeSync(fd, buf, offset, buf.length - offset);
    if (!n) throw new Error('audio cache write failed');
    offset += n;
  }
}

async function downloadBlob({ base, token, repo, sha, item, blobsDir, signal, fetchImpl }) {
  const blobPath = join(blobsDir, item.sha1);
  if (existsSync(blobPath)) {
    try { if (statSync(blobPath).size === item.size) return blobPath; } catch { /* 重新下载 */ }
  }
  mkdirSync(blobsDir, { recursive: true });
  const tmpPath = join(blobsDir, `.tmp-${item.sha1.slice(0, 12)}-${process.pid}-${randomBytes(6).toString('hex')}`);
  let fd = null;
  let reader = null;
  try {
    const url = `${base}/v1/assets/audio-blob?repo=${encodeURIComponent(repo)}&sha=${sha}&oid=${item.sha1}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/octet-stream' },
      redirect: 'manual',
      signal: combineSignal(signal, BLOB_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) throw new Error(`audio blob redirect refused (${res.status})`);
    if (!res.ok || !res.body) throw new Error(`audio blob HTTP ${res.status}`);

    fd = openSync(tmpPath, 'wx');
    const hash = createHash('sha1');
    hash.update(Buffer.from(`blob ${item.size}\0`, 'utf8'));
    let total = 0;
    reader = res.body.getReader();
    for (;;) {
      if (signal?.aborted) throw new Error('audio sync aborted');
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > item.size) throw new Error('audio blob size mismatch (overflow)');
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      hash.update(chunk);
      writeAllSync(fd, chunk);
    }
    try { reader.releaseLock(); } catch { /* ignore */ }
    reader = null;
    closeSync(fd);
    fd = null;
    if (total !== item.size || hash.digest('hex') !== item.sha1) throw new Error('audio blob sha1 mismatch');
    try {
      renameSync(tmpPath, blobPath);
    } catch (error) {
      if (existsSync(blobPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      } else {
        throw error;
      }
    }
    return blobPath;
  } finally {
    if (reader) { try { await reader.cancel(); } catch { /* ignore */ } }
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

async function mapLimit(items, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function hasCompleteTree(treeDir, files) {
  if (!existsSync(treeDir)) return false;
  for (const item of files) {
    try {
      const p = assertInside(treeDir, join(treeDir, item.path));
      const st = lstatSync(p);
      if (!st.isFile() || st.size !== item.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function materializeTree(treeDir, files, blobsDir) {
  mkdirSync(treeDir, { recursive: true });
  for (const item of files) {
    const dest = assertInside(treeDir, join(treeDir, item.path));
    try {
      const st = lstatSync(dest);
      if (st.isFile() && st.size === item.size) continue;
    } catch { /* 待创建 */ }
    const blobPath = join(blobsDir, item.sha1);
    mkdirSync(dirname(dest), { recursive: true });
    try {
      linkSync(blobPath, dest);
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      try { copyFileSync(blobPath, dest); } catch { /* 并发已建则忽略 */ }
    }
  }
}

async function doEnsure({ config, repo, sha, signal, fetchImpl, concurrency }) {
  if (signal?.aborted) throw new Error('audio sync aborted');
  if (!SAFE_REPO_RE.test(repo) || !HEX40_RE.test(String(sha || '').toLowerCase())) throw new Error('invalid audio manifest key');
  sha = sha.toLowerCase();
  const rootDir = join(resolve(config.dir), 'shared-assets');
  const blobsDir = join(rootDir, 'blobs');
  const treeDir = join(rootDir, 'trees', sha);
  mkdirSync(treeDir, { recursive: true });

  withLoopbackNoProxy(process.env);
  const base = hubBase(config);
  const token = String(config.token || '');
  const manifest = await fetchManifest({ base, token, repo, sha, signal, fetchImpl });
  if (!manifest.files.length) return { treeDir: null, count: 0, fetched: 0, bytes: 0 };

  // 进程内串行队列已保证本进程不并发写同一 treeDir；跨进程用临时目录原子切换兜底
  const stageTree = join(rootDir, 'trees', `.tmp-${sha}-${process.pid}-${randomBytes(4).toString('hex')}`);
  if (hasCompleteTree(treeDir, manifest.files)) {
    return { treeDir, count: manifest.files.length, fetched: 0, bytes: 0 };
  }

  const missing = manifest.files.filter((item) => {
    const blobPath = join(blobsDir, item.sha1);
    try { return !existsSync(blobPath) || statSync(blobPath).size !== item.size; } catch { return true; }
  });
  let fetchedBytes = 0;
  await mapLimit(missing, concurrency, async (item) => {
    if (signal?.aborted) throw new Error('audio sync aborted');
    await downloadBlob({ base, token, repo, sha, item, blobsDir, signal, fetchImpl });
    fetchedBytes += item.size;
  });

  // 在临时树目录建好全部硬链接，再原子换成正式 treeDir，并发 slot 读到的永远是完整目录
  let oldTreeDir = null;
  try {
    mkdirSync(stageTree, { recursive: true });
    materializeTree(stageTree, manifest.files, blobsDir);
    if (existsSync(treeDir)) {
      oldTreeDir = treeDir + `.old-${randomBytes(4).toString('hex')}`;
      try { renameSync(treeDir, oldTreeDir); } catch { oldTreeDir = null; }
    }
    if (!existsSync(treeDir)) {
      try { renameSync(stageTree, treeDir); } catch { /* 并发进程已建好 */ }
    }
  } finally {
    try { if (existsSync(stageTree)) rmSync(stageTree, { recursive: true, force: true }); } catch { /* ignore */ }
    try { if (oldTreeDir && existsSync(oldTreeDir)) rmSync(oldTreeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (!hasCompleteTree(treeDir, manifest.files)) {
    throw new Error('shared audio tree incomplete after sync');
  }
  return { treeDir, count: manifest.files.length, fetched: missing.length, bytes: fetchedBytes };
}

export function ensureSharedAudio({ config, repo = 'xiaowang', sha, signal = null, fetchImpl = globalThis.fetch, concurrency = DOWNLOAD_CONCURRENCY } = {}) {
  const run = () => doEnsure({ config, repo, sha, signal, fetchImpl, concurrency });
  const next = syncQueue.then(run, run);
  syncQueue = next.then(() => {}, () => {});
  return next;
}

export const AUDIO_ASSETS_REL_DIR = AUDIO_REL;
