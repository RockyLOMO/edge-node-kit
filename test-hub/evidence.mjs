/**
 * TestHub 失败证据、成功动态视觉证据与完整输出的共用安全工具（纯函数/受控文件系统操作，server 与 agent 共用）。
 * 安全约束：
 * - 证据相对路径只由安全字符组成（分段 [A-Za-z0-9@._-]，禁 '.'/'..'、反斜杠、盘符），所有读写都做 resolve 根目录包含校验；
 *   （'@' 用于 60 号慢放录像文件名 clips/<clipId>@<speed>x.webm）
 * - 遍历收集证据时不跟随符号链接 / junction（防止顺着 dist/static 链接读到别的目录）；
 * - 旧候选（失败证据 collectFailureEvidence 与默认证据上传）的单文件、类型、数量、总量上限保持不变；
 * - 成功动态视觉单元仅收集 60 号 run manifest 声明的产物 + 60 报告 + 录像，使用独立的更大但有界上限，
 *   缺失 / 超限 / 上传失败的项必须如实进入 visual-evidence.json 索引并令 complete=false，绝不冒充完整。
 */
import { createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAX_EVIDENCE_FILE_BYTES = 2 * 1024 * 1024;       // 单文件上传/存储上限 2 MiB（旧失败证据契约）
export const MAX_EVIDENCE_UNIT_BYTES = 12 * 1024 * 1024;      // 单单元证据总存储上限 12 MiB（旧失败证据契约）
export const MAX_EVIDENCE_FILES_PER_UNIT = 48;                 // 单单元旧证据文件数上限（旧失败证据契约）

// 仅 Hub 账本核验为动态视觉分片的单元（且使用 scope=visual）才可使用的有界更大上限：
export const MAX_VISUAL_EVIDENCE_FILE_BYTES = 64 * 1024 * 1024;      // 单个视觉证据/录像上限 64 MiB
export const MAX_VISUAL_EVIDENCE_UNIT_BYTES = 512 * 1024 * 1024;     // 单视觉单元证据总存储上限 512 MiB
export const MAX_VISUAL_EVIDENCE_FILES_PER_UNIT = 4000;              // 单视觉单元证据文件数上限 4000

export const VISUAL_EVIDENCE_INDEX_NAME = 'visual-evidence.json';
export const VISUAL_EVIDENCE_INDEX_KIND = 'testhub-visual-artifact-recovery';
// 视觉恢复索引预留空间（不占用收集上限）：保证最后写索引时绝不因总量/数量超限被拒
const VISUAL_INDEX_TOTAL_RESERVE_BYTES = 6 * 1024 * 1024;
const MAX_LIST_EVIDENCE_FILES = 10_000;
const MAX_MISSING_DETAIL_ITEMS = 2_000;
const MAX_PROBLEM_DETAIL_ITEMS = 100;
const MAX_MANIFEST_CASES_FOR_RECOVERY = 500;
const MAX_ARTIFACT_ENTRIES_FOR_RECOVERY = 50_000;

export const VISUAL_EVIDENCE_EXTENSIONS = new Set([
  '.json', '.png', '.jpg', '.jpeg', '.svg', '.webm', '.mp4', '.html', '.md', '.txt', '.log',
]);

const UNIT_RE = /^[0-9a-f]{64}$/;

export function isValidEvidenceUnitId(unitId) {
  return typeof unitId === 'string' && UNIT_RE.test(unitId);
}

/** 规范化并校验证据相对路径；非法抛 code='INVALID_EVIDENCE' 的 Error。 */
export function validateEvidenceRel(rel) {
  if (typeof rel !== 'string' || !rel.length || rel.length > 220 || /[\x00-\x1f\x7f]/.test(rel) || rel.includes('\\') || rel.startsWith('/')) {
    throw Object.assign(new Error('invalid evidence relative path'), { code: 'INVALID_EVIDENCE' });
  }
  const segments = rel.split('/');
  if (segments.length > 6) throw Object.assign(new Error('evidence path too deep'), { code: 'INVALID_EVIDENCE' });
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9@._-]{1,100}$/.test(seg)) {
      throw Object.assign(new Error('evidence path segment rejected'), { code: 'INVALID_EVIDENCE' });
    }
  }
  return segments.join('/');
}

export function unitEvidenceRoot(dir, unitId) {
  if (!isValidEvidenceUnitId(unitId)) throw new Error('invalid evidence unit id');
  return resolve(dir, 'evidence', unitId);
}

export function evidenceFilePath(dir, unitId, rel) {
  const cleanRel = validateEvidenceRel(rel);
  const rootDir = unitEvidenceRoot(dir, unitId);
  const target = resolve(rootDir, cleanRel);
  if (target !== rootDir && !target.startsWith(rootDir + sep)) throw new Error('evidence path escapes root');
  return target;
}

export function listEvidenceFiles(dir, unitId, options = {}) {
  const rootDir = unitEvidenceRoot(dir, unitId);
  const maxFiles = Number.isSafeInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : MAX_LIST_EVIDENCE_FILES;
  const out = [];
  const walk = (currentDir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      // 跳过正在写入的原子上传临时文件，避免并发列举/配额统计看到半截文件
      if (entry.name.startsWith('.tmp-')) continue;
      const full = join(currentDir, entry.name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(full); continue; }
      if (!st.isFile()) continue;
      const rel = relative(rootDir, full).split(sep).join('/');
      try { validateEvidenceRel(rel); } catch { continue; }
      out.push({ name: rel, size: st.size });
    }
  };
  walk(rootDir);
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function writeEvidenceFile(dir, unitId, rel, buffer) {
  const target = evidenceFilePath(dir, unitId, rel);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  writeFileSync(tmp, buffer);
  renameSync(tmp, target);
  return target;
}

/**
 * 流式写入证据文件（不整文件读进内存）：边收边算 SHA-256、超 maxBytes 立即中止并排空请求，
 * 校验 expectedSha256 与 beforeCommit 配额回调通过后才原子 rename 落位。
 * 错误 code：INVALID_EVIDENCE / EVIDENCE_FILE_TOO_LARGE / EVIDENCE_DIGEST_MISMATCH / BAD_REQUEST（HttpError 原样透传）。
 */
export async function writeEvidenceStream(dir, unitId, rel, stream, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes >= 0 ? options.maxBytes : MAX_EVIDENCE_FILE_BYTES;
  const expectedSha256 = options.expectedSha256 === undefined || options.expectedSha256 === null ? null : options.expectedSha256;
  if (expectedSha256 !== null && (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256))) {
    throw Object.assign(new Error('invalid expected evidence sha256'), { code: 'INVALID_EVIDENCE' });
  }
  if (!stream || typeof stream.on !== 'function') {
    throw Object.assign(new Error('evidence body stream required'), { code: 'BAD_REQUEST' });
  }
  const target = evidenceFilePath(dir, unitId, rel);
  const dirPath = dirname(target);
  mkdirSync(dirPath, { recursive: true });
  const tmp = join(dirPath, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const out = createWriteStream(tmp, { flags: 'wx' });
  try {
    return await new Promise((resolvePromise, rejectPromise) => {
      const hash = createHash('sha256');
      let size = 0;
      let done = false;
      const noop = () => {};
      const onDrain = () => { if (!done) { try { stream.resume(); } catch { /* ignore */ } } };
      const detach = () => {
        stream.off('data', onData);
        stream.off('end', onEnd);
        stream.off('error', onError);
        stream.off('aborted', onAborted);
        out.off('drain', onDrain);
      };
      const fail = (err, drain) => {
        if (done) return;
        done = true;
        detach();
        stream.on('error', noop);
        try { stream.pause(); } catch { /* ignore */ }
        if (drain) { try { stream.resume(); } catch { /* ignore */ } }
        rejectPromise(err);
      };
      const onError = (err) => {
        fail(Object.assign(new Error('evidence request stream failed'), { code: 'BAD_REQUEST', cause: err }), false);
      };
      const onAborted = () => onError(new Error('request aborted'));
      const onData = (chunk) => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes) {
          fail(Object.assign(new Error('request body too large'), { code: 'EVIDENCE_FILE_TOO_LARGE' }), true);
          return;
        }
        hash.update(buf);
        if (!out.write(buf)) {
          try { stream.pause(); } catch { /* ignore */ }
          out.once('drain', onDrain);
        }
      };
      const onEnd = () => {
        if (done) return;
        done = true;
        detach();
        const sha256 = hash.digest('hex');
        out.end();
        (async () => {
          await once(out, 'finish');
          if (expectedSha256 !== null && sha256 !== expectedSha256) {
            throw Object.assign(new Error('evidence sha256 mismatch'), { code: 'EVIDENCE_DIGEST_MISMATCH' });
          }
          if (typeof options.beforeCommit === 'function') await options.beforeCommit({ size, sha256 });
          renameSync(tmp, target);
          resolvePromise({ size, sha256 });
        })().catch(rejectPromise);
      };
      stream.on('data', onData);
      stream.once('end', onEnd);
      stream.once('error', onError);
      stream.once('aborted', onAborted);
      out.once('error', (err) => { if (!done) fail(err, true); });
    });
  } catch (err) {
    if (!out.closed) {
      const closed = once(out, 'close').catch(() => {});
      try { out.destroy(); } catch { /* ignore */ }
      await Promise.race([closed, new Promise((resolveWait) => {
        const timer = setTimeout(resolveWait, 1_000);
        timer.unref?.();
      })]);
    }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * 从本机失败运行目录挑出值得上传给 Hub 的证据（按优先级取，受大小/数量/总量限制；绝不跟随软链接）。
 * 优先级：error-context.md > 视觉计划/报告 JSON > 其它文本 > 失败截图（最多 8 张）。跳过 trace.zip / 视频等大文件。
 */
export function collectFailureEvidence(runDir, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? MAX_EVIDENCE_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? 10 * 1024 * 1024;
  const maxFiles = options.maxFiles ?? 24;
  const maxImages = options.maxImages ?? 8;
  if (typeof runDir !== 'string' || !runDir) return [];
  try { if (!statSync(runDir).isDirectory()) return []; } catch { return []; }

  const candidates = [];
  const walk = (currentDir, depth) => {
    if (depth > 8) return;
    let entries = [];
    try { entries = readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(currentDir, entry.name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'static') continue;
        walk(full, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) continue;
      const lower = entry.name.toLowerCase();
      if (lower === 'trace.zip' || /\.(?:zip|webm|mp4|har|bin)$/.test(lower)) continue;
      let priority = -1;
      if (lower === 'error-context.md') priority = 0;
      else if (lower === 'plan.json' || (lower.endsWith('.json') && /verdict|report|summary|result|meta|manifest|metrics/.test(lower))) priority = 1;
      else if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.log')) priority = 2;
      else if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) priority = 3;
      if (priority < 0 || (priority === 1 && st.size > 512 * 1024)) continue;
      const rel = relative(runDir, full).split(sep).join('/');
      try { validateEvidenceRel(rel); } catch { continue; }
      candidates.push({ absPath: full, name: rel, size: st.size, priority });
    }
  };
  walk(resolve(runDir), 0);
  candidates.sort((a, b) => (a.priority - b.priority) || a.name.localeCompare(b.name));

  const selected = [];
  let total = 0;
  let images = 0;
  for (const item of candidates) {
    if (selected.length >= maxFiles || total + item.size > maxTotalBytes) continue;
    if (item.priority === 3) {
      if (images >= maxImages) continue;
      images++;
    }
    total += item.size;
    selected.push({ absPath: item.absPath, name: item.name, size: item.size });
  }
  return selected;
}

/** 多行日志脱敏（保留换行与缩进，去 ANSI/控制字符、抹 token/密钥/邮箱/用户目录，截尾部 maxChars 字符）。 */
export function sanitizeLogTail(raw, { secrets = [], maxChars = 10000 } = {}) {
  let text = String(raw ?? '');
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  text = text.replace(/\r\n/g, '\n');
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    text = text.split(secret).join('[redacted]');
  }
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(token|secret|password|passwd|pwd|api[_-]?key|authorization)\b\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[redacted]');
  text = text.replace(/([?&](?:token|access_token|key|secret|password)=)[^&#\s]+/gi, '$1[redacted]');
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]');
  text = text.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"']+/gi, '$1<user>');
  text = text.replace(/\/(?:home|Users)\/[^/\s"']+/g, '/<home>');
  text = text.trim();
  if (maxChars > 0 && text.length > maxChars) text = text.slice(-maxChars);
  return text;
}

// ---------------------------------------------------------------------------
// 成功动态视觉单元：60 号证据合同产物 + 报告 + 录像的受限恢复收集
// ---------------------------------------------------------------------------

const cleanShortText = (value, max = 200) =>
  String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max);

function isContainedRel(rel) {
  return typeof rel === 'string' && rel.length > 0 && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function isSafeDirSegment(seg) {
  return typeof seg === 'string' && seg.length > 0 && seg.length <= 100 &&
    seg !== '.' && seg !== '..' && !seg.endsWith('.') && /^[A-Za-z0-9._-]+$/.test(seg);
}

/** 与 selection.mjs specKey 同一规则：去掉 game-client/tests/e2e/ 前缀与 .spec.ts 后缀；非法分段返回 null。 */
function visualSpecKey(specFile) {
  if (typeof specFile !== 'string' || !specFile || specFile.includes('\\')) return null;
  let p = specFile.replace(/^\.\//, '').replace(/^\/+/, '').trim();
  if (p.startsWith('game-client/tests/e2e/')) p = p.slice('game-client/tests/e2e/'.length);
  if (p.endsWith('.spec.ts')) p = p.slice(0, -'.spec.ts'.length);
  const parts = p.split('/');
  if (!parts.length || !parts.every(isSafeDirSegment)) return null;
  return parts.join('/');
}

/** 视觉恢复索引名与已上传文件的名称白名单（server 的 scope=visual 路由与 agent 上传前自检共用）。 */
export function isAllowedVisualEvidenceName(rel) {
  if (rel === VISUAL_EVIDENCE_INDEX_NAME) return true;
  if (typeof rel !== 'string') return false;
  try { if (validateEvidenceRel(rel) !== rel) return false; } catch { return false; }
  const dot = rel.lastIndexOf('.');
  const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : '';
  return VISUAL_EVIDENCE_EXTENSIONS.has(ext);
}

function isArtifactExtAllowed(kind, ext) {
  if (kind === 'video') return ext === '.webm' || ext === '.mp4';
  if (kind === 'frame' || kind === 'frame-detail' || kind === 'contact-sheet') return ext === '.png' || ext === '.jpg' || ext === '.jpeg';
  if (kind === 'trajectory') return ext === '.svg' || ext === '.json';
  if (kind === 'metrics' || kind === 'frame-timing') return ext === '.json';
  return false;
}

/**
 * 从 rootDir 逐级 lstat 到 absPath：任一级是符号链接/junction 直接拒绝，final 必须是普通文件；
 * 同时做 realpath 包含校验。不读取文件内容。
 */
function safeStatInside(rootDir, absPath, realRoot) {
  const rel = relative(rootDir, absPath);
  if (!isContainedRel(rel)) return { ok: false, reason: 'path-escapes-run-root' };
  const parts = rel.split(sep);
  let cur = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try { st = lstatSync(cur); } catch { return { ok: false, reason: 'missing-file' }; }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-not-allowed' };
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { ok: false, reason: 'parent-not-directory' };
    } else {
      if (!st.isFile()) return { ok: false, reason: 'not-a-regular-file' };
      try {
        const realAbs = realpathSync(absPath);
        if (!isContainedRel(relative(realRoot, realAbs))) return { ok: false, reason: 'realpath-escapes-run-root' };
      } catch { return { ok: false, reason: 'realpath-failed' }; }
      return { ok: true, size: st.size };
    }
  }
  return { ok: false, reason: 'empty-path' };
}

/** 有界、不跟随软链地列出 dynamicRoot 下的 run 级 manifest.json 候选路径（兜底定位用）。 */
function findRunManifestCandidates(rootDir, dynamicRoot, realRoot, maxFileBytes) {
  const found = [];
  const walk = (dirAbs, depth) => {
    if (found.length >= 32 || depth > 5) return;
    let entries = [];
    try { entries = readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found.length >= 32) break;
      if (entry.name.startsWith('.')) continue;
      const full = join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (entry.name !== 'manifest.json') continue;
      const st = safeStatInside(rootDir, full, realRoot);
      if (st.ok && st.size <= maxFileBytes) found.push(full);
    }
  };
  walk(dynamicRoot, 0);
  found.sort();
  const runLevel = [];
  for (const p of found) {
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.cases) && typeof parsed.protocolVersion === 'string') {
        runLevel.push(p);
      }
    } catch { /* ignore unparsable candidate */ }
  }
  return runLevel;
}

/**
 * 成功动态视觉单元的证据收集（只读 runDir，不跟随符号链接，不收集任意未声明文件）：
 * - 证据名（Hub 上的 name）取相对 60 outRoot 的规范相对路径：manifest.json、metrics.json、summary.json、index.html
 *   在根；产物名为 run manifest 中的 a.path（形如 <caseHash>/frames/000.png、<caseHash>/clips/walk@0.25x.webm），
 *   与 manifest 里的 a.path 一一对应；另附每个 case 的 manifest.json / metrics.json 与 runDir 的 plan.json（若存在）。
 * - 声明产物核对本地文件存在、非软链、sizeBytes 一致、sha256 为合法 64 位小写 hex（上传时由 Hub 流式复核字节哈希）；
 *   报告文件本地读入算 sha256（受单文件上限约束），上传时同样由 Hub 复核。
 * - 任何缺失、越界、非规范路径、类型拒绝、大小/哈希不符或超上限的项都进入 missing 并令 ok=false。
 */
export function collectVisualEvidence(runDir, options = {}) {
  const maxFileBytes = Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes >= 0
    ? options.maxFileBytes : MAX_VISUAL_EVIDENCE_FILE_BYTES;
  const maxFiles = Number.isSafeInteger(options.maxFiles) && options.maxFiles >= 1
    ? options.maxFiles : MAX_VISUAL_EVIDENCE_FILES_PER_UNIT - 1;
  const maxTotalBytes = Number.isSafeInteger(options.maxTotalBytes) && options.maxTotalBytes >= 0
    ? options.maxTotalBytes : MAX_VISUAL_EVIDENCE_UNIT_BYTES - VISUAL_INDEX_TOTAL_RESERVE_BYTES;
  const expectedRunId = typeof options.expectedRunId === 'string' && options.expectedRunId ? options.expectedRunId : null;
  const expectedCaseHashes = Array.isArray(options.expectedCaseHashes)
    ? options.expectedCaseHashes.filter((h) => typeof h === 'string' && h) : null;

  const items = [];
  const missing = [];
  const problems = [];
  let missingTotal = 0;
  let problemTotal = 0;
  let manifestRel = null;
  let manifestSha256 = null;
  let manifestRunId = null;
  let reviewStatus = null;

  const addMissing = ({ name = null, path = '', reason = 'missing' }) => {
    missingTotal += 1;
    if (missing.length < MAX_MISSING_DETAIL_ITEMS) {
      missing.push({
        name: typeof name === 'string' ? name : null,
        path: cleanShortText(path, 220),
        reason: cleanShortText(reason, 120),
      });
    } else if (missing.length === MAX_MISSING_DETAIL_ITEMS) {
      missing.push({ name: null, path: '', reason: 'additional missing items omitted from detail list' });
    }
  };
  const addProblem = (msg) => {
    problemTotal += 1;
    if (problems.length < MAX_PROBLEM_DETAIL_ITEMS) problems.push(cleanShortText(msg, 240));
    else if (problems.length === MAX_PROBLEM_DETAIL_ITEMS) problems.push('additional problems omitted');
  };
  const result = (ok) => ({
    ok: Boolean(ok) && problemTotal === 0 && missingTotal === 0 && items.length > 0 && manifestRel !== null,
    manifestRel,
    manifestSha256,
    runId: manifestRunId,
    reviewStatus,
    items,
    missing,
    missingTotal,
    problems,
    problemTotal,
  });

  if (typeof runDir !== 'string' || !runDir) {
    addProblem('visual runDir is not a non-empty string');
    return result(false);
  }
  const rootDir = resolve(runDir);
  let rootSt = null;
  try { rootSt = lstatSync(rootDir); } catch { /* handled below */ }
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    addProblem('visual runDir is missing, not a directory, or a symlink');
    return result(false);
  }
  let realRoot;
  try { realRoot = realpathSync(rootDir); } catch {
    addProblem('visual runDir realpath failed');
    return result(false);
  }

  const dynamicRoot = options.dynamicRoot ? resolve(options.dynamicRoot) : resolve(rootDir, 'dynamic-root');
  if (!isContainedRel(relative(rootDir, dynamicRoot))) {
    addProblem('dynamicRoot escapes isolated runDir');
    return result(false);
  }

  const specKey = typeof options.specFile === 'string' ? visualSpecKey(options.specFile) : null;
  const readManifestCandidate = (abs) => {
    const st = safeStatInside(rootDir, abs, realRoot);
    if (!st.ok) return { ok: false, reason: st.reason };
    if (st.size > maxFileBytes) return { ok: false, reason: 'file-size-cap' };
    try {
      const buf = readFileSync(abs);
      const json = JSON.parse(buf.toString('utf8'));
      if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray(json.cases)) {
        return { ok: false, reason: 'manifest-is-not-review-manifest' };
      }
      return { ok: true, abs, buf, json };
    } catch {
      return { ok: false, reason: 'manifest-invalid-json' };
    }
  };

  let manifestInfo = null;
  if (specKey) {
    const primaryAbs = resolve(dynamicRoot, ...specKey.split('/'), 'manifest.json');
    if (isContainedRel(relative(dynamicRoot, primaryAbs))) {
      const tried = readManifestCandidate(primaryAbs);
      if (tried.ok) manifestInfo = tried;
      else if (tried.reason !== 'missing-file') {
        // 主路径存在但损坏/类型不对：不静默换用别的清单冒充
        if (tried.reason === 'manifest-is-not-review-manifest' || tried.reason === 'manifest-invalid-json') {
          addProblem(`expected 60 manifest is invalid (${tried.reason})`);
          return result(false);
        }
      }
    }
  }
  if (!manifestInfo) {
    const found = findRunManifestCandidates(rootDir, dynamicRoot, realRoot, maxFileBytes)
      .map((p) => readManifestCandidate(p))
      .filter((m) => m.ok && (!expectedRunId || m.json.runId === expectedRunId));
    if (found.length === 1) manifestInfo = found[0];
    else if (found.length > 1) {
      addProblem(`ambiguous 60 manifests under dynamic root (${found.length})`);
      return result(false);
    }
  }
  if (!manifestInfo) {
    addProblem('60 run manifest.json not found in isolated visual evidence root');
    addMissing({ name: 'manifest.json', path: 'manifest.json', reason: 'manifest-missing' });
    return result(false);
  }

  const { abs: manifestAbs, buf: manifestBuf, json: manifest } = manifestInfo;
  const outRoot = dirname(manifestAbs);
  manifestRel = 'manifest.json';
  manifestSha256 = createHash('sha256').update(manifestBuf).digest('hex');
  manifestRunId = typeof manifest.runId === 'string' ? manifest.runId : null;
  reviewStatus = typeof manifest.reviewStatus === 'string' ? manifest.reviewStatus : null;
  if (!manifestRunId) addProblem('manifest.json missing string runId');
  if (expectedRunId && manifestRunId !== expectedRunId) addProblem('manifest runId does not match isolated runId');
  if (manifest.cases.length === 0) addProblem('manifest.json declares zero cases');
  if (manifest.cases.length > MAX_MANIFEST_CASES_FOR_RECOVERY) {
    addProblem(`manifest.json case count exceeds recovery bound (${MAX_MANIFEST_CASES_FOR_RECOVERY})`);
  }

  const byName = new Map();
  const addCandidate = (cand) => {
    const { name, absPath, baseDir, kind, priority, relLabel, isArtifact } = cand;
    let cleanName;
    try { cleanName = validateEvidenceRel(name); } catch {
      addMissing({ name: null, path: relLabel, reason: 'invalid-evidence-rel' });
      return;
    }
    if (cleanName !== name || relative(baseDir, absPath).split(sep).join('/') !== cleanName || resolve(baseDir, cleanName) !== absPath) {
      addMissing({ name: null, path: relLabel, reason: 'noncanonical-relative-path' });
      return;
    }
    if (!isContainedRel(relative(rootDir, absPath))) {
      addMissing({ name: null, path: relLabel, reason: 'path-escapes-run-root' });
      return;
    }
    const ext = extname(cleanName).toLowerCase();
    if (isArtifact) {
      if (!isArtifactExtAllowed(kind, ext)) {
        addMissing({ name: cleanName, path: relLabel, reason: 'artifact-kind-or-type-rejected' });
        return;
      }
    } else if (!VISUAL_EVIDENCE_EXTENSIONS.has(ext)) {
      addMissing({ name: cleanName, path: relLabel, reason: 'report-type-rejected' });
      return;
    }

    const st = safeStatInside(rootDir, absPath, realRoot);
    if (!st.ok) {
      addMissing({ name: cleanName, path: relLabel, reason: st.reason });
      return;
    }
    if (st.size > maxFileBytes) {
      addMissing({ name: cleanName, path: relLabel, reason: 'file-size-cap' });
      return;
    }
    if (cand.declaredSize !== null && cand.declaredSize !== undefined) {
      if (!Number.isSafeInteger(cand.declaredSize) || cand.declaredSize < 0) {
        addMissing({ name: cleanName, path: relLabel, reason: 'invalid-declared-size' });
        return;
      }
      if (cand.declaredSize !== st.size) {
        addMissing({ name: cleanName, path: relLabel, reason: 'size-mismatch' });
        return;
      }
    }

    if (cand.declaredSha256 !== null && cand.declaredSha256 !== undefined
      && (typeof cand.declaredSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cand.declaredSha256))) {
      addMissing({ name: cleanName, path: relLabel, reason: 'invalid-declared-sha256' });
      return;
    }
    // 始终实算磁盘文件字节 SHA-256：既防同大小内容漂移漏检，也保证后续 x-evidence-sha256 与实际上传字节一致
    let sha256;
    try {
      const buf = readFileSync(absPath);
      if (buf.length !== st.size) {
        addMissing({ name: cleanName, path: relLabel, reason: 'size-mismatch' });
        return;
      }
      sha256 = createHash('sha256').update(buf).digest('hex');
    } catch {
      addMissing({ name: cleanName, path: relLabel, reason: 'read-failed' });
      return;
    }
    if (cand.declaredSha256 !== null && cand.declaredSha256 !== undefined && sha256 !== cand.declaredSha256.toLowerCase()) {
      addMissing({ name: cleanName, path: relLabel, reason: 'sha256-mismatch' });
      return;
    }
    const prev = byName.get(cleanName);
    if (prev) {
      if (prev.sha256 !== sha256 || prev.size !== st.size) addProblem(`conflicting evidence name declared twice: ${cleanName}`);
      return;
    }
    byName.set(cleanName, { absPath, name: cleanName, size: st.size, sha256, kind, priority });
  };

  const addReportAt = (name, absPath, baseDir, priority = 1, known = null) => addCandidate({
    name, absPath, baseDir, kind: 'report', priority, relLabel: name, isArtifact: false,
    declaredSha256: null, declaredSize: null, ...(known || {}),
  });

  // 1) 60 run manifest 自身（最高优先级，客户端可先拿到产物哈希清单）与 60 报告
  addReportAt('manifest.json', manifestAbs, outRoot, 0, { knownSha256: manifestSha256, declaredSize: manifestBuf.length });
  addReportAt('metrics.json', resolve(outRoot, 'metrics.json'), outRoot, 1);
  addReportAt('summary.json', resolve(outRoot, 'summary.json'), outRoot, 1);
  addReportAt('index.html', resolve(outRoot, 'index.html'), outRoot, 1);
  // TestHub 写入的本次分片计划（存在则附带，不在则不强求）
  const planAbs = resolve(rootDir, 'plan.json');
  if (safeStatInside(rootDir, planAbs, realRoot).ok) {
    addReportAt('plan.json', planAbs, rootDir, 1);
  }

  // 2) manifest 声明的每个 case 的报告与全部声明产物
  let artifactSeen = 0;
  const casesToVisit = manifest.cases.slice(0, MAX_MANIFEST_CASES_FOR_RECOVERY);
  const plannedSet = expectedCaseHashes && expectedCaseHashes.length ? new Set(casesToVisit.map((c) => c?.caseHash)) : null;
  if (expectedCaseHashes && plannedSet) {
    for (const h of expectedCaseHashes) {
      if (!plannedSet.has(h)) addProblem(`manifest.json is missing planned caseHash ${cleanShortText(h, 64)}`);
    }
  }

  for (const c of casesToVisit) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      addMissing({ name: null, path: 'case', reason: 'invalid-case-entry' });
      continue;
    }
    let caseDir = typeof c.caseHash === 'string' ? c.caseHash : '';
    const firstArtifactPath = Array.isArray(c.artifacts) && c.artifacts.length > 0 && typeof c.artifacts[0]?.path === 'string'
      ? c.artifacts[0].path : null;
    if (firstArtifactPath && isSafeDirSegment(firstArtifactPath.split('/')[0])) caseDir = firstArtifactPath.split('/')[0];
    if (isSafeDirSegment(caseDir)) {
      addReportAt(`${caseDir}/manifest.json`, resolve(outRoot, caseDir, 'manifest.json'), outRoot, 1);
      addReportAt(`${caseDir}/metrics.json`, resolve(outRoot, caseDir, 'metrics.json'), outRoot, 1);
    } else {
      addMissing({ name: null, path: `${cleanShortText(caseDir, 80)}/manifest.json`, reason: 'invalid-case-dir' });
    }

    if (!Array.isArray(c.artifacts)) {
      addMissing({ name: null, path: `${cleanShortText(caseDir, 80)}/artifacts`, reason: 'case-artifacts-missing' });
      continue;
    }
    for (const a of c.artifacts) {
      artifactSeen += 1;
      if (artifactSeen > MAX_ARTIFACT_ENTRIES_FOR_RECOVERY) break;
      const declaredPath = a && typeof a.path === 'string' ? a.path : '';
      if (!declaredPath) {
        addMissing({ name: null, path: declaredPath || `${caseDir}/artifact`, reason: 'empty-artifact-path' });
        continue;
      }
      const abs = resolve(outRoot, declaredPath);
      if (!isContainedRel(relative(outRoot, abs)) || relative(outRoot, abs).split(sep).join('/') !== declaredPath) {
        addMissing({ name: null, path: declaredPath, reason: 'noncanonical-or-traversal-path' });
        continue;
      }
      try { validateEvidenceRel(declaredPath); } catch {
        addMissing({ name: null, path: declaredPath, reason: 'invalid-evidence-rel' });
        continue;
      }
      addCandidate({
        name: declaredPath,
        absPath: abs,
        baseDir: outRoot,
        kind: a && typeof a.kind === 'string' ? a.kind : '',
        priority: a?.kind === 'video' ? 2 : (a?.kind === 'contact-sheet' || a?.kind === 'trajectory' ? 3 : 4),
        relLabel: declaredPath,
        isArtifact: true,
        declaredSha256: a?.sha256 ?? null,
        declaredSize: a?.sizeBytes === undefined ? null : a.sizeBytes,
      });
    }
    if (artifactSeen > MAX_ARTIFACT_ENTRIES_FOR_RECOVERY) {
      addProblem(`manifest artifact count exceeds recovery bound (${MAX_ARTIFACT_ENTRIES_FOR_RECOVERY})`);
      break;
    }
  }

  // 3) 按优先级与文件名稳定排序后套用文件数与总量上限；被上限截掉的项明确记入 missing
  const ordered = [...byName.values()].sort((a, b) => (a.priority - b.priority) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let totalBytes = 0;
  for (const c of ordered) {
    if (items.length >= maxFiles) {
      addMissing({ name: c.name, path: c.name, reason: 'file-count-cap' });
      continue;
    }
    if (totalBytes + c.size > maxTotalBytes) {
      addMissing({ name: c.name, path: c.name, reason: 'total-bytes-cap' });
      continue;
    }
    totalBytes += c.size;
    items.push({ absPath: c.absPath, name: c.name, size: c.size, sha256: c.sha256, kind: c.kind });
  }

  return result(true);
}
