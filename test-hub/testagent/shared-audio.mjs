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
const PACK_TIMEOUT_MS = 120_000;
const DOWNLOAD_CONCURRENCY = 8;
const PACK_CONCURRENCY = 4;
const PACK_BATCH_MAX_FILES = 256;
const PACK_BATCH_MAX_BYTES = 24 * 1024 * 1024;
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

function writeBlobAtomically(blobPath, buf) {
  const blobsDir = dirname(blobPath);
  mkdirSync(blobsDir, { recursive: true });
  const tmpPath = join(blobsDir, `.tmp-${blobPath.slice(-12)}-${process.pid}-${randomBytes(6).toString('hex')}`);
  let fd = null;
  try {
    fd = openSync(tmpPath, 'wx');
    writeAllSync(fd, buf);
    closeSync(fd);
    fd = null;
    try {
      renameSync(tmpPath, blobPath);
    } catch (error) {
      if (existsSync(blobPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      } else {
        throw error;
      }
    }
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

class StreamByteReader {
  constructor(body, signal) {
    this.reader = body.getReader();
    this.buf = Buffer.alloc(0);
    this.pos = 0;
    this.eof = false;
    this.signal = signal;
  }

  async fill(target) {
    while (this.buf.length - this.pos < target && !this.eof) {
      if (this.signal?.aborted) throw new Error('audio sync aborted');
      const { value, done } = await this.reader.read();
      if (done) { this.eof = true; break; }
      if (!value || !value.byteLength) continue;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      this.buf = this.pos >= this.buf.length ? chunk : Buffer.concat([this.buf.subarray(this.pos), chunk]);
      this.pos = 0;
    }
    return this.buf.length - this.pos;
  }

  async readExact(n) {
    const avail = await this.fill(n);
    if (avail === 0 && n > 0) return null;
    if (avail < n) throw new Error('audio pack stream truncated');
    const out = Buffer.from(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    if (this.pos >= this.buf.length) { this.buf = Buffer.alloc(0); this.pos = 0; }
    return out;
  }

  async cancel() {
    try { await this.reader.cancel(); } catch { /* ignore */ }
    try { this.reader.releaseLock(); } catch { /* ignore */ }
  }
}

/**
 * 批量拉取一组音频 blob（单请求 HTTP 流式读回多帧，每帧 sha1 与 manifest size 强校验通过后才落盘）。
 * 返回 'ok' 或 'unsupported'（旧 Hub 返回 404/405 时由调用方回退逐 blob 接口）；401/403 等鉴权错误直接抛出不吞。
 */
async function downloadPackBatch({ base, token, repo, sha, items, blobsDir, signal, fetchImpl }) {
  const res = await fetchImpl(`${base}/v1/assets/audio-pack`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/octet-stream' },
    body: JSON.stringify({ repo, sha, oids: items.map((i) => i.sha1) }),
    redirect: 'manual',
    signal: combineSignal(signal, PACK_TIMEOUT_MS),
  });
  if (res.status === 404 || res.status === 405) {
    try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
    return 'unsupported';
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`audio pack redirect refused (${res.status})`);
  if (!res.ok || !res.body) {
    const err = new Error(`audio pack HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const expected = new Map(items.map((i) => [i.sha1, i.size]));
  const done = new Set();
  const reader = new StreamByteReader(res.body, signal);
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('audio sync aborted');
      const lenBuf = await reader.readExact(4);
      if (lenBuf === null) break; // 完整帧边界上的 EOF
      const headerLen = lenBuf.readUInt32LE(0);
      if (headerLen < 10 || headerLen > 512) throw new Error('audio pack frame header length invalid');
      const headerBytes = await reader.readExact(headerLen);
      if (!headerBytes) throw new Error('audio pack header missing');
      let h;
      try { h = JSON.parse(headerBytes.toString('utf8')); } catch { throw new Error('audio pack header json invalid'); }
      if (!h || typeof h !== 'object' || typeof h.oid !== 'string') throw new Error('audio pack header shape invalid');
      const oid = h.oid.toLowerCase();
      if (!expected.has(oid) || done.has(oid) || h.size !== expected.get(oid)) throw new Error('audio pack frame unexpected or duplicate');
      const size = expected.get(oid);
      const data = await reader.readExact(size);
      if (!data) throw new Error('audio pack data missing');
      const digest = createHash('sha1').update(Buffer.from(`blob ${size}\0`, 'utf8')).update(data).digest('hex');
      if (digest !== oid) throw new Error('audio pack blob sha1 mismatch');
      writeBlobAtomically(join(blobsDir, oid), data);
      done.add(oid);
    }
  } finally {
    await reader.cancel();
  }
  if (done.size !== expected.size) throw new Error('audio pack incomplete');
  return done.size;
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

  const byOid = new Map();
  for (const item of manifest.files) {
    if (!byOid.has(item.sha1)) byOid.set(item.sha1, item);
  }
  const uniqueMissing = [];
  for (const item of byOid.values()) {
    const blobPath = join(blobsDir, item.sha1);
    let ok = false;
    try { ok = existsSync(blobPath) && statSync(blobPath).size === item.size; } catch { ok = false; }
    if (!ok) uniqueMissing.push(item);
  }

  // 先走批量帧流（一次持久 cat-file --batch 回多帧，4 路并发），把 2 万+ 次请求压到几十次
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const item of uniqueMissing) {
    if (cur.length >= PACK_BATCH_MAX_FILES || (cur.length > 0 && curBytes + item.size > PACK_BATCH_MAX_BYTES)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(item);
    curBytes += item.size;
  }
  if (cur.length) batches.push(cur);

  let packSupported = true;
  let packFetchedCount = 0;
  let fetchedBytes = 0;
  if (batches.length) {
    await mapLimit(batches, PACK_CONCURRENCY, async (batch) => {
      if (signal?.aborted) throw new Error('audio sync aborted');
      if (!packSupported) return;
      try {
        const r = await downloadPackBatch({ base, token, repo, sha, items: batch, blobsDir, signal, fetchImpl });
        if (r === 'unsupported') packSupported = false;
        else if (typeof r === 'number') {
          packFetchedCount += r;
          fetchedBytes += batch.reduce((s, i) => s + i.size, 0);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error && (error.status === 401 || error.status === 403)) throw error;
        // 单批网络/流中途异常不致命：本批未落盘的部分交给下方逐 blob 兜底补齐
      }
    });
  }

  // 兜底：旧 Hub 无批量路由、或某批中途断流时，仅对仍缺失的 blob 走原逐文件接口（已完成的不重下）
  const remaining = [];
  for (const item of uniqueMissing) {
    const blobPath = join(blobsDir, item.sha1);
    let ok = false;
    try { ok = existsSync(blobPath) && statSync(blobPath).size === item.size; } catch { ok = false; }
    if (!ok) remaining.push(item);
  }
  await mapLimit(remaining, concurrency, async (item) => {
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
  return { treeDir, count: manifest.files.length, fetched: packFetchedCount + remaining.length, bytes: fetchedBytes };
}

export function ensureSharedAudio({ config, repo = 'xiaowang', sha, signal = null, fetchImpl = globalThis.fetch, concurrency = DOWNLOAD_CONCURRENCY } = {}) {
  const run = () => doEnsure({ config, repo, sha, signal, fetchImpl, concurrency });
  const next = syncQueue.then(run, run);
  syncQueue = next.then(() => {}, () => {});
  return next;
}

export const AUDIO_ASSETS_REL_DIR = AUDIO_REL;
