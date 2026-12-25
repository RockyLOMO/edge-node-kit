/**
 * TestHub 失败证据与完整输出的共用安全工具（纯函数/受控文件系统操作，server 与 agent 共用）。
 * 安全约束：
 * - 证据相对路径只由安全字符组成（分段 [A-Za-z0-9._-]，禁 '.'/'..'），所有读写都做 resolve 根目录包含校验；
 * - 遍历收集证据时不跟随符号链接 / junction（防止顺着 dist/static 链接读到别的目录）；
 * - 单文件、单单元总字节、文件数都有硬上限；大文件（trace.zip、视频等）不默认上传。
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

export const MAX_EVIDENCE_FILE_BYTES = 2 * 1024 * 1024;       // 单文件上传/存储上限 2 MiB
export const MAX_EVIDENCE_UNIT_BYTES = 12 * 1024 * 1024;      // 单单元证据总存储上限 12 MiB
export const MAX_EVIDENCE_FILES_PER_UNIT = 48;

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
    if (!seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9._-]{1,100}$/.test(seg)) {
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

export function listEvidenceFiles(dir, unitId) {
  const rootDir = unitEvidenceRoot(dir, unitId);
  const out = [];
  const walk = (currentDir) => {
    if (out.length >= 200) return;
    let entries = [];
    try { entries = readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= 200) break;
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
