/**
 * 73 号前端异常采集（T-02）：一次安装、有界去重与限流、只发白名单字段，绝不拦截 console / 覆盖 fetch / 记录点击或路由 URL。
 * 模块顶层零 DOM 副作用（可被 api.ts 与入口安全 import）；只有 installClientErrors 会挂 window 监听。
 * 默认仅在生产构建发送；测试注入 send 假发送器即启用发送。失败静默、不重试、不影响游戏会话。
 */
import {
  CLIENT_ERROR_MAX_FRAMES,
  FRAME_FILE_RE,
  FRAME_POS_MAX,
  normalizeTraceIdValue,
  type ClientErrorFrame,
  type ClientErrorGroup,
  type ClientErrorKind,
  type ClientErrorReport,
  type ClientErrorSurface,
  type ClientErrorType,
} from '../../../../../shared/gm/clientError';
import { extractStackFrames as extractStackFramesCore } from '../../../../../tools/diagnostics/client-error-core.mjs';
import { buildRelease, postDiagnostics, reportScene } from './lowFps';

type Scene = ClientErrorReport['scene'];
type ErrorType = ClientErrorType;

export interface ClientErrorInstallOptions {
  apiRoot: string;
  surface: ClientErrorSurface;
  /** 注入假发送器用于测试；未传时走同源 postDiagnostics（3 秒超时） */
  send?: (payload: ClientErrorReport) => void | Promise<void>;
  /** 覆盖默认启用条件（默认：有 send 即开启；无 send 时 import.meta.env.PROD 才发送） */
  enabled?: boolean;
  now?: () => number;
  /** 测试注入窗口/EventTarget；默认全局 window */
  win?: (Window & typeof globalThis) | EventTarget;
  /** 提取堆栈同源校验用的 origin；默认取 location.origin */
  origin?: string;
}

export interface ClientErrorCaptureExtra {
  group?: ClientErrorGroup;
  frames?: ClientErrorFrame[];
  status?: number;
  sourceTraceId?: string;
  errorType?: ClientErrorType;
}

export interface ClientErrorHandle {
  uninstall(): void;
}

interface ActiveReporter {
  surface: ClientErrorSurface;
  sendReport(payload: ClientErrorReport): void;
  capture(kind: ClientErrorKind, err?: unknown, extra?: ClientErrorCaptureExtra): void;
  apiStatus(status: number, sourceTraceId: string | null | undefined, group: ClientErrorGroup): void;
  apiTimeout(group: ClientErrorGroup, err?: unknown): void;
  uninstall(): void;
}

let active: ActiveReporter | null = null;
let currentScene: Scene = 'other';

/** 本地有界错误日志（仅存内存，供家长中心「设置 → 错误日志」查看与复制；绝不落盘、绝不上传）。 */
export const CLIENT_ERROR_LOG_MAX = 100;

export interface ClientErrorLogEntry {
  at: number;
  kind: ClientErrorKind | 'action';
  group: ClientErrorGroup;
  scene: Scene;
  traceId?: string;
  status?: number;
  code?: string;
  reason?: string;
  opId?: string;
  errorType?: ClientErrorType;
  message?: string;
}

const errorLogBuffer: ClientErrorLogEntry[] = [];

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatLogTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function sanitizeLogText(raw: unknown, maxLen = 160): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function recordClientErrorLog(entry: Omit<ClientErrorLogEntry, 'at' | 'scene'> & { at?: number; scene?: string }): void {
  const traceId = normalizeTraceIdValue(entry.traceId);
  const record: ClientErrorLogEntry = {
    at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now(),
    kind: entry.kind,
    group: entry.group,
    scene: entry.scene ? reportScene(entry.scene) : currentScene,
    ...(traceId ? { traceId } : {}),
    ...(typeof entry.status === 'number' && Number.isInteger(entry.status) ? { status: entry.status } : {}),
    ...(sanitizeLogText(entry.code, 64) ? { code: sanitizeLogText(entry.code, 64) } : {}),
    ...(sanitizeLogText(entry.reason, 64) ? { reason: sanitizeLogText(entry.reason, 64) } : {}),
    ...(sanitizeLogText(entry.opId, 80) ? { opId: sanitizeLogText(entry.opId, 80) } : {}),
    ...(entry.errorType ? { errorType: entry.errorType } : {}),
    ...(sanitizeLogText(entry.message, 160) ? { message: sanitizeLogText(entry.message, 160) } : {}),
  };
  errorLogBuffer.push(record);
  if (errorLogBuffer.length > CLIENT_ERROR_LOG_MAX) {
    errorLogBuffer.splice(0, errorLogBuffer.length - CLIENT_ERROR_LOG_MAX);
  }
}

export function getClientErrorLogs(): readonly ClientErrorLogEntry[] {
  return errorLogBuffer;
}

export function clearClientErrorLogs(): void {
  errorLogBuffer.length = 0;
}

/** 格式化为可读文本（最新记录在前），供家长中心只读 textarea 展示与复制。 */
export function formatClientErrorLogs(): string {
  if (!errorLogBuffer.length) return '';
  const lines: string[] = [];
  for (let i = errorLogBuffer.length - 1; i >= 0; i -= 1) {
    const e = errorLogBuffer[i];
    const parts = [`[${formatLogTime(e.at)}]`, `[${e.kind}]`, `scene=${e.scene}`, `group=${e.group}`];
    if (e.status !== undefined) parts.push(`status=${e.status}`);
    if (e.code) parts.push(`code=${e.code}`);
    if (e.reason) parts.push(`reason=${e.reason}`);
    if (e.errorType) parts.push(`type=${e.errorType}`);
    if (e.traceId) parts.push(`traceId=${e.traceId}`);
    if (e.opId) parts.push(`opId=${e.opId}`);
    const head = parts.join(' ');
    lines.push(e.message ? `${head} — ${e.message}` : head);
  }
  return lines.join('\n');
}

/** 只允许白名单场景离开浏览器；GM、登录、启动期保持 other。 */
export function setClientErrorScene(scene: string): void {
  currentScene = reportScene(scene);
}

/** api 路径 → 固定分组（只传分组字符串，绝不传 URL 或参数）。 */
export function apiGroupForPath(path: string): ClientErrorGroup {
  const p = String(path || '').toLowerCase();
  if (p.includes('diagnostics/')) return 'other';
  if (p.startsWith('auth') || p.includes('/auth/')) return 'auth';
  if (p.includes('photo')) return 'photo';
  if (p.includes('phone')) return 'phone';
  if (p.startsWith('gm') || p.includes('/gm')) return 'gm';
  if (p.includes('save') || p.startsWith('saves/') || p.startsWith('characters/')) return 'save';
  return 'other';
}

const KNOWN_ERROR_TYPES = new Set<string>(['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']);

function errorNameOf(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const n = (err as { name?: unknown }).name;
  return typeof n === 'string' ? n : '';
}

function errorTypeOf(err: unknown, kind: ClientErrorKind, fallback?: ClientErrorType): ClientErrorType {
  if (fallback) return fallback;
  if (kind === 'resource') return 'Other';
  const n = errorNameOf(err);
  return KNOWN_ERROR_TYPES.has(n) ? (n as ErrorType) : (err instanceof Error && n === 'Error' ? 'Error' : 'Other');
}

function validPos(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= FRAME_POS_MAX;
}

/** 从 Error.stack 提取同源构建产物文件名与行列（复用 tools/diagnostics/client-error-core.mjs 单一实现）。 */
export function extractStackFrames(err: unknown, origin: string): ClientErrorFrame[] {
  return extractStackFramesCore(err, origin, {
    maxFrames: CLIENT_ERROR_MAX_FRAMES,
    fileRe: FRAME_FILE_RE,
    posMax: FRAME_POS_MAX,
  });
}

/** 客户端去重键：服务端 fingerprint 元组顺序 + sourceTraceId（并发两次不同请求的 5xx 各自发送，互不吞掉）。 */
function dedupeKeyOf(p: ClientErrorReport): string {
  const f = p.frames[0];
  const tuple = [
    p.release, p.surface, p.scene, p.kind, p.errorType,
    f ? f.file : null, f ? f.line : null, f ? f.column : null,
    p.status !== undefined ? p.status : null, p.group,
    p.sourceTraceId ?? null,
  ];
  const s = JSON.stringify(tuple);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16) + ':' + s.length.toString(36);
}

export function installClientErrors(options: ClientErrorInstallOptions): ClientErrorHandle {
  if (active) return { uninstall: active.uninstall };

  const surface = options.surface;
  const now = options.now ?? (() => Date.now());
  const win: any = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const origin = options.origin || (win?.location?.origin ?? (typeof location !== 'undefined' ? location.origin : ''));
  const isProdBuild = Boolean(import.meta.env && (import.meta.env as { PROD?: boolean }).PROD);
  const enabled = options.send ? true : (options.enabled ?? isProdBuild);
  const customSend = options.send;
  const sendFn = (payload: ClientErrorReport): void | Promise<void> => {
    if (customSend) return customSend(payload);
    if (!enabled) return undefined;
    return postDiagnostics(options.apiRoot, 'diagnostics/client-error', payload, 3_000);
  };

  const lastSentByFp = new Map<string, number>();
  const weakSeen = new WeakSet<object>();
  const sentTimestamps: number[] = [];

  const deliver = (payload: ClientErrorReport): void => {
    if (!enabled) return;
    let online = true;
    try { if (typeof navigator !== 'undefined' && navigator.onLine === false) online = false; } catch { /* 无 navigator 视为在线 */ }
    if (!online) return;

    const t = now();
    const key = dedupeKeyOf(payload);
    const prev = lastSentByFp.get(key);
    if (prev !== undefined && t - prev < 60_000) return;

    while (sentTimestamps.length && t - sentTimestamps[0] >= 60_000) sentTimestamps.shift();
    if (sentTimestamps.length >= 10) return; // 全页滚动 60 秒最多 10 条错误发送（独立于低帧）

    if (!lastSentByFp.has(key) && lastSentByFp.size >= 100) {
      const oldest = lastSentByFp.keys().next().value as string | undefined;
      if (oldest !== undefined) lastSentByFp.delete(oldest);
    }
    lastSentByFp.set(key, t);
    sentTimestamps.push(t);

    try {
      void Promise.resolve(sendFn(payload)).catch(() => { /* 发送失败静默 */ });
    } catch { /* 同步异常也绝不影响游戏 */ }
  };

  const capture = (kind: ClientErrorKind, err?: unknown, extra: ClientErrorCaptureExtra = {}): void => {
    const hasObj = Boolean(err && typeof err === 'object');
    if (hasObj) {
      if (weakSeen.has(err as object)) return; // 同一 Error 对象已捕获过（跨 boot/route/promise 不重复）
      const n = errorNameOf(err);
      // RuleError / 主动取消 / 音频自动播放限制 / 已处理的 ApiError 均不上报
      if (n === 'RuleError' || n === 'ApiError' || ((n === 'AbortError' || n === 'NotAllowedError') && kind !== 'timeout')) return;
      weakSeen.add(err as object);
    }
    const isApi = kind === 'api';
    let status: number | undefined;
    let sourceTraceId: string | undefined;
    if (isApi) {
      const s = extra.status;
      if (typeof s !== 'number' || !Number.isInteger(s) || s < 500 || s > 599) return; // 仅 5xx
      status = s;
      sourceTraceId = normalizeTraceIdValue(extra.sourceTraceId);
    }
    const group: ClientErrorGroup = extra.group ?? (kind === 'script' ? 'script' : kind === 'storage' ? 'save' : surface === 'gm' ? 'gm' : 'other');
    const errorType = errorTypeOf(err, kind, extra.errorType);
    const errMsg = err instanceof Error ? err.message : undefined;
    if (!isApi) {
      recordClientErrorLog({
        at: now(),
        kind,
        group,
        scene: surface === 'gm' ? 'other' : currentScene,
        ...(sourceTraceId ? { traceId: sourceTraceId } : {}),
        ...(status !== undefined ? { status } : {}),
        errorType,
        ...(errMsg ? { message: errMsg } : {}),
      });
    }
    if (!enabled) return;
    const frames = kind === 'resource' ? [] : (extra.frames ? extra.frames.slice(0, CLIENT_ERROR_MAX_FRAMES).filter(validFrame) : extractStackFrames(err, origin));
    const payload: ClientErrorReport = {
      release: buildRelease(),
      scene: surface === 'gm' ? 'other' : currentScene,
      surface,
      kind,
      errorType,
      frames,
      group,
      ...(status !== undefined ? { status } : {}),
      ...(sourceTraceId !== undefined ? { sourceTraceId } : {}),
    };
    deliver(payload);
  };

  const apiStatus = (status: number, sourceTraceId: string | null | undefined, group: ClientErrorGroup): void => {
    if (!enabled || status < 500 || status > 599 || !Number.isInteger(status)) return;
    const payload: ClientErrorReport = {
      release: buildRelease(),
      scene: surface === 'gm' ? 'other' : currentScene,
      surface,
      kind: 'api',
      errorType: 'Error',
      frames: [],
      group,
      status,
      ...(normalizeTraceIdValue(sourceTraceId) !== undefined ? { sourceTraceId: normalizeTraceIdValue(sourceTraceId) } : {}),
    };
    deliver(payload);
  };

  const apiTimeout = (group: ClientErrorGroup, err?: unknown): void => {
    capture('timeout', err, { group, frames: extractStackFrames(err, origin) });
  };

  const isElementTarget = (t: unknown): t is { tagName: string; src?: string; href?: string; rel?: string } =>
    Boolean(t && typeof t === 'object' && typeof (t as { tagName?: unknown }).tagName === 'string');

  const sameOriginUrl = (raw: unknown): boolean => {
    if (typeof raw !== 'string' || !raw || !origin) return false;
    try { return new URL(raw, origin).origin === new URL(origin).origin; } catch { return false; }
  };

  const onError = (event: Event): void => {
    const ev = event as ErrorEvent & { target?: unknown };
    if (isElementTarget(ev.target)) {
      const tag = ev.target.tagName.toUpperCase();
      if (tag === 'SCRIPT') {
        if (sameOriginUrl(ev.target.src)) capture('resource', null, { group: 'script', errorType: 'Other', frames: [] });
      } else if (tag === 'LINK') {
        const rel = String(ev.target.rel || '').toLowerCase().split(/\s+/);
        if (rel.includes('stylesheet') && sameOriginUrl(ev.target.href)) capture('resource', null, { group: 'stylesheet', errorType: 'Other', frames: [] });
      } else if (tag === 'IMG') {
        if (sameOriginUrl(ev.target.src)) capture('resource', null, { group: 'img', errorType: 'Other', frames: [] });
      }
      return;
    }
    capture('script', ev.error ?? undefined, { group: 'script' });
  };

  const onUnhandledRejection = (event: Event): void => {
    // 绝不 preventDefault：保留浏览器原有异常输出
    const reason = (event as PromiseRejectionEvent).reason;
    capture('promise', reason, { group: surface === 'gm' ? 'gm' : 'other' });
  };

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('error', onError, true);
    win.addEventListener('unhandledrejection', onUnhandledRejection, false);
  }

  const handle: ClientErrorHandle = { uninstall };
  const reporter: ActiveReporter = {
    surface,
    sendReport: deliver,
    capture,
    apiStatus,
    apiTimeout,
    uninstall,
  };

  function uninstall(): void {
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('error', onError, true);
      win.removeEventListener('unhandledrejection', onUnhandledRejection, false);
    }
    lastSentByFp.clear();
    sentTimestamps.length = 0;
    if (active === reporter) active = null;
    currentScene = 'other';
  }

  active = reporter;
  return handle;
}

function validFrame(f: unknown): f is ClientErrorFrame {
  return Boolean(f && typeof f === 'object'
    && typeof (f as ClientErrorFrame).file === 'string' && FRAME_FILE_RE.test((f as ClientErrorFrame).file)
    && validPos((f as ClientErrorFrame).line) && validPos((f as ClientErrorFrame).column));
}

/** 供 main.ts 的已 catch 边界调用（boot / route / storage 等）；未安装时安全空转。 */
export function captureClientError(kind: ClientErrorKind, err?: unknown, extra?: ClientErrorCaptureExtra): void {
  active?.capture(kind, err, extra);
}

/** 供 api.ts 在响应 5xx 处直接调用（不经过 ApiError 实例，不修改原 ApiError 抛出语义）。 */
export function reportApiStatus(status: number, sourceTraceId: string | null | undefined, group: ClientErrorGroup): void {
  active?.apiStatus(status, sourceTraceId, group);
}

/** 供 api.ts 在确认是自身超时计时器触发的 abort 处调用。 */
export function reportApiTimeout(group: ClientErrorGroup, err?: unknown): void {
  active?.apiTimeout(group, err);
}
