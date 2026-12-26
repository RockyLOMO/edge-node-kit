#!/usr/bin/env node
/**
 * 73 号精简版（T-04 查询，按用户决策不含 sourcemap/--maps 还原）：
 * 一条命令聚合本地 Pino JSONL 里的 client_error / low_fps，支持按 TraceId（含 sourceTraceId）、fingerprint、
 * release、scene、event 与时间窗口交集过滤。只读本地文件或 stdin，绝不连接生产。
 *
 * 用法：
 *   npm run --silent diagnostics -- --file server.log --since 24h --json
 *   npm run --silent diagnostics -- --file D:\xiaowang\data\logs --since 24h
 *   npm run --silent diagnostics -- --file server.log --trace-id 7de29e6fb9404e1d9765b7b9fcb48860
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const MAX_GROUPS = 2000;
const TOP_GROUPS = 20;
const HOUR_MS = 3_600_000;
const VALUE_FLAGS = new Map([
  ['--file', 'file'], ['--since', 'since'], ['--event', 'event'], ['--release', 'release'],
  ['--scene', 'scene'], ['--trace-id', 'traceId'], ['--fingerprint', 'fingerprint'],
]);
const BOOL_FLAGS = new Map([['--json', 'json']]);

export function parseDiagnosticsArgs(argv) {
  const opts = { file: '', since: 24, event: '', release: '', scene: '', traceId: '', fingerprint: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOL_FLAGS.has(arg)) { opts[BOOL_FLAGS.get(arg)] = true; continue; }
    if (!VALUE_FLAGS.has(arg)) throw new Error(`未知参数：${arg}`);
    const val = argv[i + 1];
    if (val === undefined) throw new Error(`参数 ${arg} 缺少取值`);
    i += 1;
    opts[VALUE_FLAGS.get(arg)] = val;
  }
  const raw = String(opts.since).trim().replace(/h$/i, '');
  if (!/^\d+$/.test(raw)) throw new Error('--since 必须是 1..720 的整数小时');
  const n = Number(raw);
  if (n < 1 || n > 720) throw new Error('--since 必须在 1..720 小时之间');
  opts.sinceHours = n;
  if (opts.event && opts.event !== 'low_fps' && opts.event !== 'client_error' && opts.event !== 'server_error') {
    throw new Error('--event 只能是 low_fps、client_error 或 server_error');
  }
  return opts;
}

function toTimeMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const p = Date.parse(v);
    if (Number.isFinite(p)) return p;
  }
  return null;
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function classifyRecord(rec) {
  if (rec.event === 'client_error') return 'client_error';
  if (rec.event === 'low_fps') return 'low_fps';
  // TestHub / TestAgent / 看板统一错误日志 JSONL（与 game 同格式同工具查询，复用 server_error 聚合视图）
  if (rec.event === 'testhub_error') return 'server_error';
  if (rec.msg === 'app error' || rec.msg === 'unhandled error') return 'server_error';
  return '';
}

function stackSummary(rec) {
  const err = rec.err;
  if (err && typeof err === 'object' && typeof err.stack === 'string') return err.stack.split('\n').slice(0, 8).join('\n').slice(0, 900);
  return '';
}

function blankGroup(rec, key, kind) {
  const t = rec._t;
  const release = typeof rec.release === 'string' && rec.release ? rec.release : 'unknown';
  const base = {
    event: kind,
    release,
    count: 1,
    firstMs: t,
    lastMs: t,
    traceId: typeof rec.traceId === 'string' ? rec.traceId : '',
    sortKey: key,
  };
  if (kind === 'server_error') {
    return {
      event: 'server_error',
      msg: String(rec.msg || rec.event || 'server_error'),
      code: typeof rec.code === 'string' ? rec.code : null,
      statusCode: num(rec.statusCode) ?? (rec.res && typeof rec.res.statusCode === 'number' ? rec.res.statusCode : null),
      errorMessage: rec.err && typeof rec.err.message === 'string' ? rec.err.message : null,
      stack: stackSummary(rec),
      count: 1,
      firstMs: t,
      lastMs: t,
      traceId: typeof rec.traceId === 'string' ? rec.traceId : '',
      sortKey: key,
    };
  }
  if (rec.event === 'low_fps') {
    const avg = num(rec.avgFps);
    return {
      ...base,
      scene: String(rec.scene ?? ''),
      threshold: num(rec.threshold),
      minFps: num(rec.minFps),
      worstAvgFps: avg,
      maxDurationMs: num(rec.durationMs) ?? 0,
      severeCount: (avg ?? Infinity) < 25 ? 1 : 0,
    };
  }
  const frames = Array.isArray(rec.frames) ? rec.frames : [];
  return {
    ...base,
    fingerprint: String(rec.fingerprint ?? ''),
    kind: String(rec.kind ?? ''),
    errorType: String(rec.errorType ?? ''),
    surface: String(rec.surface ?? ''),
    scene: String(rec.scene ?? ''),
    group: String(rec.group ?? ''),
    status: num(rec.status),
    sourceTraceId: typeof rec.sourceTraceId === 'string' ? rec.sourceTraceId : null,
    firstFrame: frames.length ? frames[0] : null,
  };
}

function absorb(g, rec) {
  const t = rec._t;
  g.count += 1;
  if (t < g.firstMs) g.firstMs = t;
  const isLatest = t >= g.lastMs;
  if (isLatest) {
    g.lastMs = t;
    g.traceId = typeof rec.traceId === 'string' ? rec.traceId : g.traceId;
  }
  if (g.event === 'low_fps') {
    const avg = num(rec.avgFps);
    const minF = num(rec.minFps);
    const dur = num(rec.durationMs);
    if (avg !== null && (g.worstAvgFps === null || avg < g.worstAvgFps)) g.worstAvgFps = avg;
    if (minF !== null && (g.minFps === null || minF < g.minFps)) g.minFps = minF;
    if (dur !== null && dur > g.maxDurationMs) g.maxDurationMs = dur;
    if (avg !== null && avg < 25) g.severeCount += 1;
    return;
  }
  if (g.event === 'server_error') {
    const s = stackSummary(rec);
    if (s) g.stack = s;
    if (rec.err && typeof rec.err.message === 'string') g.errorMessage = rec.err.message;
    const sc = num(rec.statusCode) ?? (rec.res && typeof rec.res.statusCode === 'number' ? rec.res.statusCode : null);
    if (sc !== null) g.statusCode = sc;
    return;
  }
  if (isLatest) {
    const frames = Array.isArray(rec.frames) ? rec.frames : [];
    if (frames.length) g.firstFrame = frames[0];
    if (typeof rec.sourceTraceId === 'string' && rec.sourceTraceId) g.sourceTraceId = rec.sourceTraceId;
    const st = num(rec.status);
    if (st !== null) g.status = st;
    if (rec.errorType) g.errorType = String(rec.errorType);
  }
}

export function createAggregator(opts, nowMs = Date.now()) {
  const groups = new Map();
  const cutoff = nowMs - opts.sinceHours * HOUR_MS;
  const state = { invalidLines: 0, truncated: false };

  function processLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { state.invalidLines += 1; return; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) { state.invalidLines += 1; return; }
    const kind = classifyRecord(rec);
    if (!kind) return;
    const t = toTimeMs(rec.time);
    if (t === null) { state.invalidLines += 1; return; }
    if (t < cutoff) return;
    if (opts.event && kind !== opts.event) return;
    const release = typeof rec.release === 'string' && rec.release ? rec.release : 'unknown';
    if (opts.release && release !== opts.release) return;
    if (opts.scene && String(rec.scene ?? '') !== opts.scene) return;
    if (opts.traceId && rec.traceId !== opts.traceId && rec.sourceTraceId !== opts.traceId) return;
    if (opts.fingerprint && rec.fingerprint !== opts.fingerprint) return;

    rec._t = t;
    const key = kind === 'low_fps'
      ? `low|${release}|${String(rec.scene ?? '')}|${String(rec.threshold ?? '')}`
      : kind === 'server_error'
        ? `srv|${String(rec.msg || '')}|${String(rec.code || '')}|${String(rec.path || '')}|${String((rec.err && rec.err.message) || '')}`
        : `err|${String(rec.fingerprint ?? '') || `${rec.kind}|${rec.errorType}|${rec.scene}|${rec.group}`}`;

    let g = groups.get(key);
    if (!g) {
      if (groups.size >= MAX_GROUPS) { state.truncated = true; return; }
      g = blankGroup(rec, key, kind);
      groups.set(key, g);
      return;
    }
    absorb(g, rec);
  }

  function result() {
    const sorted = [...groups.values()].sort((a, b) =>
      (b.count - a.count) || (b.lastMs - a.lastMs) || String(a.sortKey).localeCompare(String(b.sortKey)));
    const top = sorted.slice(0, TOP_GROUPS).map((g) => {
      const { firstMs, lastMs, sortKey, ...rest } = g;
      void sortKey;
      return { ...rest, firstAt: new Date(firstMs).toISOString(), lastAt: new Date(lastMs).toISOString() };
    });
    return { groups: top, invalidLines: state.invalidLines, truncated: state.truncated };
  }

  return { processLine, result };
}

function fmtNum(n) {
  return n === null || n === undefined ? '—' : String(Math.round(n * 100) / 100);
}

function formatText(res) {
  const lines = [];
  lines.push(`命中分组 ${res.groups.length} 组（坏行 ${res.invalidLines} 行${res.truncated ? '，分组已达 2000 上限并截断新组' : ''}）。数字为限流后日志记录条数，不推算实际错误次数或用户数。`);
  res.groups.forEach((g, i) => {
    if (g.event === 'low_fps') {
      lines.push(`${i + 1}. [低帧] release=${g.release} scene=${g.scene} 阈值=${g.threshold} · 上报 ${g.count} 条（严重 ${g.severeCount}）· 最低 minFps=${fmtNum(g.minFps)} 最差 avgFps=${fmtNum(g.worstAvgFps)} 最长持续=${g.maxDurationMs}ms`);
      lines.push(`   首次 ${g.firstAt} 末次 ${g.lastAt} · 最新样本 TraceId=${g.traceId || '—'}`);
    } else if (g.event === 'server_error') {
      lines.push(`${i + 1}. [服务端错误] ${g.msg}${g.code ? ' code=' + g.code : ''}${g.statusCode !== null ? ' HTTP=' + g.statusCode : ''} · ${g.count} 条 · ${g.errorMessage || ''}`);
      lines.push(`   首次 ${g.firstAt} 末次 ${g.lastAt} · TraceId=${g.traceId || '—'}`);
      if (g.stack) lines.push('   堆栈：' + g.stack.split('\n').slice(0, 4).join('\n   '));
    } else {
      const f = g.firstFrame ? `${g.firstFrame.file}:${g.firstFrame.line}:${g.firstFrame.column}` : '无帧坐标';
      lines.push(`${i + 1}. [异常] fp=${g.fingerprint || '—'} ${g.kind}/${g.errorType} scene=${g.scene} surface=${g.surface} group=${g.group}${g.status !== null ? ` HTTP=${g.status}` : ''} · 上报 ${g.count} 条`);
      lines.push(`   首次 ${g.firstAt} 末次 ${g.lastAt} · 最新样本 TraceId=${g.traceId || '—'} · 原请求 sourceTraceId=${g.sourceTraceId || '—'} · 首帧=${f}`);
    }
  });
  if (!res.groups.length) lines.push('（所选条件下没有诊断记录）');
  return lines.join('\n');
}

function resolveInputFiles(fileArg) {
  if (!fileArg) return null;
  const p = resolve(fileArg);
  if (!existsSync(p)) throw new Error(`日志路径不存在：${fileArg}`);
  const st = statSync(p);
  if (st.isFile()) return [p];
  if (st.isDirectory()) {
    return readdirSync(p).filter((name) => /\.(?:jsonl|log)$/i.test(name)).sort().map((name) => join(p, name));
  }
  throw new Error(`--file 不是普通文件或目录：${fileArg}`);
}

export async function runDiagnostics(opts, { stdin, nowMs = Date.now() } = {}) {
  const agg = createAggregator(opts, nowMs);
  const files = resolveInputFiles(opts.file);
  if (!files) {
    const rl = createInterface({ input: stdin || process.stdin, crlfDelay: Infinity });
    for await (const line of rl) agg.processLine(line);
  } else {
    for (const f of files) {
      const rl = createInterface({ input: createReadStream(f, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of rl) agg.processLine(line);
    }
  }
  return agg.result();
}

async function main() {
  const opts = parseDiagnosticsArgs(process.argv.slice(2));
  const res = await runDiagnostics(opts);
  process.stdout.write(opts.json ? JSON.stringify(res) + '\n' : formatText(res) + '\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`diagnostics: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
