/**
 * 只读 TraceId 日志检索服务（仅 GM admin 可调用）：
 * - 按 UTC 日期文件 game-server-YYYY-MM-DD.jsonl 倒序流式扫描，避免整文件读入内存；
 * - 复用 log-stream.ts 的 LOG_FILE_RE 与 trace-context.ts 的 normalizeTraceId；
 * - 同时匹配 traceId 与 sourceTraceId（前端 5xx client_error 上报携带原请求 ID）；
 * - 纵深防御：递归脱敏敏感字段、截断超长字符串、限制匹配条数与总扫描字节数。
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { LOG_FILE_RE } from './log-stream.ts';
import { normalizeTraceId } from '../trace-context.ts';
import { validationFailed } from '../errors.ts';

export const TRACE_QUERY_DEFAULT_DAYS = 7;
export const TRACE_QUERY_MAX_DAYS = 31;
export const TRACE_QUERY_DEFAULT_LIMIT = 100;
export const TRACE_QUERY_MAX_LIMIT = 200;
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const MAX_STRING_LEN = 4000;
const MAX_REDACT_DEPTH = 6;
const SENSITIVE_KEY_RE = /^(cookie|set-cookie|authorization|password|token|secret|apikey|api_key)$/i;

export interface TraceLogQueryOptions {
  days?: number;
  limit?: number;
}

export interface TraceLogQueryResult {
  traceId: string;
  days: number;
  scannedFiles: string[];
  totalMatches: number;
  truncated: boolean;
  invalidLines: number;
  entries: Record<string, unknown>[];
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}…[truncated]` : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) out[k] = '[REDACTED]';
    else out[k] = sanitizeValue(v, depth + 1);
  }
  return out;
}

function candidateFiles(logDir: string, days: number): Array<{ name: string; fullPath: string; size: number }> {
  if (!existsSync(logDir)) return [];
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  const matched: Array<{ name: string; fullPath: string; size: number }> = [];
  for (const name of names) {
    if (!LOG_FILE_RE.test(name)) continue;
    const fullPath = join(logDir, name);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      matched.push({ name, fullPath, size: st.size });
    } catch {
      /* 并发清理跳过 */
    }
  }
  matched.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return matched.slice(0, days);
}

export async function queryLogsByTraceId(
  logDir: string,
  rawTraceId: string,
  options: TraceLogQueryOptions = {},
): Promise<TraceLogQueryResult> {
  const traceId = normalizeTraceId(rawTraceId);
  if (!traceId) throw validationFailed('traceId 须为 16 或 32 位非全零十六进制字符串');
  const days = options.days ?? TRACE_QUERY_DEFAULT_DAYS;
  const limit = options.limit ?? TRACE_QUERY_DEFAULT_LIMIT;
  if (!Number.isInteger(days) || days < 1 || days > TRACE_QUERY_MAX_DAYS) {
    throw validationFailed(`days 须为 1–${TRACE_QUERY_MAX_DAYS} 的整数`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > TRACE_QUERY_MAX_LIMIT) {
    throw validationFailed(`limit 须为 1–${TRACE_QUERY_MAX_LIMIT} 的整数`);
  }

  const files = candidateFiles(logDir, days);
  const scannedFiles: string[] = [];
  const entries: Record<string, unknown>[] = [];
  let truncated = false;
  let invalidLines = 0;
  let scannedBytes = 0;

  for (const file of files) {
    if (entries.length >= limit || scannedBytes >= MAX_SCAN_BYTES) {
      truncated = true;
      break;
    }
    scannedFiles.push(file.name);
    const stream = createReadStream(file.fullPath, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        scannedBytes += Buffer.byteLength(line, 'utf8') + 1;
        if (!line.trim()) continue;
        if (!line.toLowerCase().includes(traceId)) {
          if (scannedBytes >= MAX_SCAN_BYTES) {
            truncated = true;
            break;
          }
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          invalidLines += 1;
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const obj = parsed as Record<string, unknown>;
        const tid = typeof obj.traceId === 'string' ? obj.traceId.toLowerCase() : '';
        const sid = typeof obj.sourceTraceId === 'string' ? obj.sourceTraceId.toLowerCase() : '';
        if (tid !== traceId && sid !== traceId) continue;
        if (entries.length >= limit) {
          truncated = true;
          break;
        }
        entries.push(sanitizeValue(obj) as Record<string, unknown>);
        if (scannedBytes >= MAX_SCAN_BYTES) {
          truncated = true;
          break;
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  return {
    traceId,
    days,
    scannedFiles,
    totalMatches: entries.length,
    truncated,
    invalidLines,
    entries,
  };
}
