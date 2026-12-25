/**
 * 公开 GA 原生 CI 与 Hub 之间通过「GitHub Job 纯文本日志」传递的极简结构化载荷规范（纯 Node，零第三方依赖）。
 *
 * 方向红线：GA job 从不主动连接 TestHub Hub；job 只把硬件信息与测试结果按 XW_*_CHUNK 分块打到 stdout，
 * TestHub Hub 服务端再通过 GitHub 官方 API 拉取日志、重组并严格白名单校验后入库。
 */
import { availableParallelism, cpus, platform, arch, totalmem } from 'node:os';
import { detectGpuInfo, normalizeGpuInfo } from './testagent/gpu-info.mjs';

const MAX_ITEM_ERROR = 1200;

const cleanText = (value, max = 160) => String(value ?? '')
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

export function collectHostInfo() {
  let gpu = null;
  try { gpu = normalizeGpuInfo(detectGpuInfo({ timeoutMs: 4000 })); } catch { gpu = null; }
  let cpuModel = '';
  try { cpuModel = cleanText(cpus()?.[0]?.model ?? '', 120); } catch { cpuModel = ''; }
  let cores = 1;
  try { cores = Math.max(1, Number(availableParallelism()) || 1); } catch { /* default 1 */ }
  return {
    cpuModel: cpuModel || 'unknown',
    cpus: cores,
    memTotalMb: Math.round(Number(totalmem() || 0) / 1048576),
    platform: platform(),
    arch: arch(),
    gpu: gpu ?? { model: '未检测到独立显卡', kind: 'virtual' },
  };
}

export function formatMarkerLines(marker, obj, chunkSize = 2400) {
  const safeChunk = Number.isInteger(chunkSize) && chunkSize >= 64 && chunkSize % 4 === 0 ? chunkSize : 2400;
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  const parts = [];
  for (let i = 0; i < b64.length; i += safeChunk) parts.push(b64.slice(i, i + safeChunk));
  if (!parts.length) parts.push('');
  return parts.map((p, i) => `XW_${marker}_CHUNK ${i + 1}/${parts.length} ${p}`).join('\n');
}

/** 从 GitHub 下载的日志文本（可能带行首时间戳前缀与 ANSI 颜色码）重组 JSON。 */
export function parseMarkerChunks(logText, marker) {
  if (typeof logText !== 'string' || !logText) return null;
  const token = `XW_${marker}_CHUNK`;
  const byIndex = new Map();
  let expectedTotal = null;
  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const at = line.indexOf(token + ' ');
    if (at < 0) continue;
    const rest = line.slice(at + token.length + 1);
    const m = /^(\d+)\/(\d+)\s+([A-Za-z0-9+/=]*)\s*$/.exec(rest);
    if (!m) continue;
    const idx = Number(m[1]), total = Number(m[2]);
    if (!Number.isInteger(idx) || !Number.isInteger(total) || total < 1 || total > 4000 || idx < 1 || idx > total) continue;
    if (expectedTotal === null) expectedTotal = total;
    if (total !== expectedTotal) {
      // 同一日志里若意外出现多组（例如重试重印），以最大总块数且完整的一组为准；先简单重置为后一组
      byIndex.clear();
      expectedTotal = total;
    }
    byIndex.set(idx, m[3]);
  }
  if (!expectedTotal || byIndex.size !== expectedTotal) return null;
  const ordered = [];
  for (let i = 1; i <= expectedTotal; i++) {
    if (!byIndex.has(i)) return null;
    ordered.push(byIndex.get(i));
  }
  try {
    const json = Buffer.from(ordered.join(''), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function validRepoTestFile(value) {
  const p = cleanText(value, 300).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || p.includes('..') || p.startsWith('/')) return null;
  if (!/^(?:game-client|game-server|test-hub|tools)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p)) return null;
  return p;
}

function nonNegInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(100_000_000, Math.round(n)) : fallback;
}

function normalizeHost(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const gpu = normalizeGpuInfo(raw.gpu) ?? { model: cleanText(raw.gpuModel ?? '', 160) || null, kind: 'unknown' };
  return {
    cpuModel: cleanText(raw.cpuModel ?? '', 120) || null,
    cpus: nonNegInt(raw.cpus, 0) || null,
    memTotalMb: nonNegInt(raw.memTotalMb, 0) || null,
    platform: cleanText(raw.platform ?? '', 32) || null,
    arch: cleanText(raw.arch ?? '', 32) || null,
    gpu: gpu && gpu.model ? gpu : null,
  };
}

/** Hub 侧严格校验日志解析出的结果摘要，返回可安全写入 unit_runs 的结构（计数由 items 重算保证一致）。 */
export function sanitizeResultSummary(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const items = [];
  const seen = new Set();
  for (const entry of raw.items.slice(0, 500)) {
    if (!entry || typeof entry !== 'object') continue;
    const file = validRepoTestFile(entry.file);
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const failedCount = nonNegInt(entry.failedCount, 0);
    const totalCount = nonNegInt(entry.totalCount, 0);
    const passedCount = Math.min(totalCount, nonNegInt(entry.passedCount, Math.max(0, totalCount - failedCount)));
    const status = (entry.status === 'failed' || failedCount > 0) ? 'failed' : 'passed';
    items.push({
      file,
      kind: cleanText(entry.kind ?? raw.kind ?? '', 64) || 'test',
      status,
      totalCount,
      passedCount,
      failedCount: status === 'failed' ? failedCount : 0,
      skippedCount: nonNegInt(entry.skippedCount, 0),
      durationMs: nonNegInt(entry.durationMs, 0),
      error: entry.error ? cleanText(entry.error, MAX_ITEM_ERROR) : null,
    });
  }
  return {
    suite: cleanText(raw.suite ?? '', 40) || 'test',
    kind: cleanText(raw.kind ?? '', 64) || 'test',
    shard: cleanText(raw.shard ?? '', 32) || null,
    host: normalizeHost(raw.host),
    durationMs: nonNegInt(raw.durationMs, 0),
    items,
  };
}

/** 遍历 Vitest Task 树（File.task.tasks 嵌套 Suite / Test），返回 [{ name, state, duration, error }]。 */
export function flattenVitestTasks(tasks, out = []) {
  if (!Array.isArray(tasks)) return out;
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'test') {
      const r = t.result ?? {};
      const state = String(r.state ?? (t.mode === 'skip' || t.mode === 'todo' ? 'skip' : 'unknown'));
      const firstErr = Array.isArray(r.errors) && r.errors.length
        ? cleanText(r.errors[0]?.message ?? String(r.errors[0] ?? ''), MAX_ITEM_ERROR)
        : null;
      out.push({ name: String(t.name ?? ''), state, durationMs: nonNegInt(r.duration, 0), error: firstErr });
    } else if (Array.isArray(t.tasks)) {
      flattenVitestTasks(t.tasks, out);
    }
  }
  return out;
}
