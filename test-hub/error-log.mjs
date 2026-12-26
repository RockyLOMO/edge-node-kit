/**
 * TestHub Hub 与 TestAgent 共用的错误日志模块（单份实现，与 game 复用同一套 TraceId + JSONL + 诊断查询契约）：
 * - JSONL 字段与 game-server Pino 对齐（time/level/traceId/msg/err{message,stack}/event），event='testhub_error'
 *   由 scripts/diagnostics.mjs 直接识别并聚合到 server_error 视图（--trace-id 一条命令查全部，不写第二套查询器）；
 * - 限流复用 tools/diagnostics/client-error-core.mjs 的 createClientErrorLimiter（game 同一实现）；
 * - TestHub 自动上报的错误日志只保留 24 小时：按 UTC 小时切分文件 testhub-error-YYYY-MM-DD-HH.jsonl，滚动清理超 24h 文件。
 */
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createClientErrorLimiter, sanitizeStackFrames } from '../tools/diagnostics/client-error-core.mjs';
import { currentTraceId, newTraceId, normalizeTraceId } from './trace-context.mjs';

const RETENTION_MS = 24 * 3600_000; // 硬约束：只存 24h
const HOUR_MS = 3600_000;
const LOG_FILE_RE = /^testhub-error-(\d{4}-\d{2}-\d{2})-(\d{2})\.jsonl$/;

function cleanText(value, max = 400) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function redact(text, secrets = []) {
  let s = String(text ?? '').replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
  for (const sec of secrets) {
    if (typeof sec === 'string' && sec.length >= 8) s = s.split(sec).join('[redacted]');
  }
  return s;
}

function cleanStack(raw, secrets) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.split(/\r?\n/).slice(0, 8)
    .map((line) => redact(line, secrets).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240))
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500);
}

export function createErrorLogger({ dir = null, source = 'hub', machineId = null, upload = null, secrets = () => [], now = () => Date.now() } = {}) {
  const localLimiter = createClientErrorLimiter({ perUserPerMin: 60, perIpPerMin: 60, globalPerMin: 240, maxKeys: 2048 });
  const ingestLimiter = createClientErrorLimiter({ perUserPerMin: 120, perIpPerMin: 30, globalPerMin: 1000, maxKeys: 4096 });
  const recentKeys = new Map();
  let logsDirReady = false;
  let lastCleanupHour = -1;

  function ensureDirAndCleanup(hourKey, ts) {
    if (!dir) return null;
    const logsDir = join(dir, 'logs');
    if (!logsDirReady) {
      mkdirSync(logsDir, { recursive: true });
      logsDirReady = true;
    }
    const hourSlot = Math.floor(ts / HOUR_MS);
    if (lastCleanupHour !== hourSlot) {
      lastCleanupHour = hourSlot;
      const cutoff = ts - RETENTION_MS;
      try {
        for (const name of readdirSync(logsDir)) {
          const m = LOG_FILE_RE.exec(name);
          if (!m) continue;
          const t = Date.parse(`${m[1]}T${m[2]}:00:00.000Z`);
          if (Number.isFinite(t) && t < cutoff) {
            try { unlinkSync(join(logsDir, name)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
    return join(logsDir, `testhub-error-${hourKey}.jsonl`);
  }

  function writeRecord(rec) {
    try {
      const ts = now();
      // UTC hour key: YYYY-MM-DD-HH（与 ensureDirAndCleanup 的正则严格对应）
      const hourKey = rec.time.slice(0, 13).replace('T', '-');
      const file = ensureDirAndCleanup(hourKey, ts);
      if (file) appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
    } catch { /* 落盘失败绝不抛给测试 */ }
  }

  /**
   * 记录一条错误（本端产生）。
   * - 有 upload 回调（TestAgent）时自动异步上传 Hub（fire-and-forget，失败静默）。
   * - 返回 traceId（含完整 JSONL 行字段 traceId），供调用方需要时透传。
   */
  function record(input = {}) {
    try {
      const ts = now();
      const secretsList = typeof secrets === 'function' ? secrets() : (Array.isArray(secrets) ? secrets : []);
      const tid = normalizeTraceId(input.traceId) ?? currentTraceId() ?? newTraceId();
      const stageRaw = cleanText(input.stage, 64).replace(/[^A-Za-z0-9:_-]/g, '') || 'runtime';
      const errObj = input.error && typeof input.error === 'object' ? input.error : null;
      const rawMsg = input.message !== undefined ? input.message : (errObj ? errObj.message : input.error);
      const msg = cleanText(redact(rawMsg ?? 'error', secretsList), 400) || 'error';
      const code = cleanText(input.code ?? errObj?.code, 64).replace(/[^A-Za-z0-9_.-]/g, '') || null;
      const stack = cleanStack(input.stack ?? (errObj ? errObj.stack : null), secretsList);
      const mid = cleanText(input.machineId ?? machineId, 64) || null;
      const uid = cleanText(input.unitId, 80).replace(/[^A-Za-z0-9:_-]/g, '') || null;

      const dedupeKey = `${stageRaw}|${code || ''}|${msg}`;
      const prev = recentKeys.get(dedupeKey);
      if (prev !== undefined && ts - prev < 15_000) return { traceId: tid, deduped: true };
      if (recentKeys.size > 2000) {
        for (const [k, t] of recentKeys) if (ts - t > 60_000) recentKeys.delete(k);
        if (recentKeys.size > 2500) recentKeys.clear();
      }
      recentKeys.set(dedupeKey, ts);
      if (!localLimiter.hit(null, mid || source, ts)) return { traceId: tid, limited: true };

      const rec = {
        time: new Date(ts).toISOString(),
        level: 50,
        traceId: tid,
        event: 'testhub_error',
        source: cleanText(input.source ?? source, 32) || source,
        msg: `[${stageRaw}${mid ? ' ' + mid : ''}] ${msg}`,
        ...(code ? { code } : {}),
        stage: stageRaw,
        ...(mid ? { machineId: mid } : {}),
        ...(uid ? { unitId: uid } : {}),
        err: { message: msg, ...(stack ? { stack } : {}) },
      };
      writeRecord(rec);
      if (typeof upload === 'function') {
        Promise.resolve().then(() => upload({ ...rec })).catch(() => { /* 上传失败静默 */ });
      }
      return { traceId: tid, recorded: true };
    } catch {
      return null;
    }
  }

  /** Hub 侧接收 TestAgent 上报的错误条目：严格白名单重建字段，machineId 强制取鉴权身份防伪造，写同一 JSONL。 */
  function ingestFromAgent(entry, authenticatedMachineId, extra = {}) {
    try {
      const ts = now();
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      if (!ingestLimiter.hit(authenticatedMachineId || 'agent', authenticatedMachineId || 'agent', ts)) return false;
      const msg = cleanText(redact(entry.err?.message ?? entry.msg ?? '', []), 400) || 'error';
      const tid = normalizeTraceId(entry.traceId) ?? newTraceId();
      const stage = cleanText(extra.stage ?? entry.stage, 64).replace(/[^A-Za-z0-9:_-]/g, '') || 'remote';
      const mid = cleanText(authenticatedMachineId ?? extra.machineId, 64) || null;
      const code = cleanText(entry.code, 64).replace(/[^A-Za-z0-9_.-]/g, '') || null;
      const stack = cleanStack(entry.err?.stack ?? entry.stack, []);
      const uid = cleanText(entry.unitId, 80).replace(/[^A-Za-z0-9:_-]/g, '') || null;
      const rec = {
        time: new Date(ts).toISOString(),
        level: 50,
        traceId: tid,
        event: 'testhub_error',
        source: cleanText(extra.source ?? 'testagent', 32) || 'testagent',
        msg: `[${stage}${mid ? ' ' + mid : ''}] ${msg}`,
        ...(code ? { code } : {}),
        stage,
        ...(mid ? { machineId: mid } : {}),
        ...(uid ? { unitId: uid } : {}),
        err: { message: msg, ...(stack ? { stack } : {}) },
      };
      writeRecord(rec);
      return true;
    } catch {
      return false;
    }
  }

  const webLimiter = createClientErrorLimiter({ perUserPerMin: 6, perIpPerMin: 6, globalPerMin: 60, maxKeys: 2048 });

  /** Hub 侧接收看板页面上报的浏览器错误：无需 admin token，但严格限流 + 白名单清洗 + 帧正则校验。 */
  function ingestFromWeb(raw, clientKey = 'local') {
    try {
      if (!webLimiter.hit(null, clientKey || 'local', now())) return false;
      const item = sanitizeDashboardErrorReport(raw);
      if (!item) return false;
      const ts = now();
      const tid = normalizeTraceId(raw?.traceId) ?? currentTraceId() ?? newTraceId();
      const stage = `web:${item.kind}`;
      const rec = {
        time: new Date(ts).toISOString(),
        level: 50,
        traceId: tid,
        event: 'testhub_error',
        source: 'dashboard',
        msg: `[${stage}] ${item.message}`,
        stage,
        ...(item.frames.length ? { frames: item.frames } : {}),
        err: { message: item.message, ...(item.stack ? { stack: item.stack } : {}) },
      };
      writeRecord(rec);
      return true;
    } catch {
      return false;
    }
  }

  return { record, ingestFromAgent, ingestFromWeb };
}

/** 纯函数：清洗看板上报的一条错误负载（严格白名单字段、帧校验复用 client-error-core）。 */
export function sanitizeDashboardErrorReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kindRaw = typeof raw.kind === 'string' ? raw.kind : 'error';
  const kind = ['error', 'unhandledrejection', 'fetch', 'timeout'].includes(kindRaw) ? kindRaw : 'error';
  const message = cleanText(redact(raw.message, []), 300) || 'dashboard error';
  // 绝不保留 URL/查询参数/域名路径，只留错误摘要
  const safeMessage = message.replace(/https?:\/\/\S+/gi, '[url]').replace(/\?[^\s]*/g, '');
  const stack = cleanStack(raw.stack, []);
  const frames = sanitizeStackFrames(raw.frames);
  return { kind, message: safeMessage, ...(stack ? { stack } : {}), ...(frames.length ? { frames } : {}) };
}
