import { LOW_FPS_SCENES } from './gameSettings.ts';

/** 73 号前端异常自动上报共享契约（纯常量与类型，零 IO，浏览器与服务端共用）。 */
export const CLIENT_ERROR_KINDS = [
  'script', 'resource', 'promise', 'boot', 'route', 'storage', 'api', 'timeout',
] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export const CLIENT_ERROR_TYPES = [
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'Other',
] as const;
export type ClientErrorType = (typeof CLIENT_ERROR_TYPES)[number];

export const CLIENT_ERROR_GROUPS = [
  'auth', 'save', 'phone', 'photo', 'gm', 'other', 'script', 'stylesheet', 'img',
] as const;
export type ClientErrorGroup = (typeof CLIENT_ERROR_GROUPS)[number];

export const CLIENT_ERROR_SURFACES = ['game', 'gm'] as const;
export type ClientErrorSurface = (typeof CLIENT_ERROR_SURFACES)[number];

export type ClientErrorScene = (typeof LOW_FPS_SCENES)[number];

export interface ClientErrorFrame {
  file: string;
  line: number;
  column: number;
}

export interface ClientErrorReport {
  release: string;
  scene: ClientErrorScene;
  surface: ClientErrorSurface;
  kind: ClientErrorKind;
  errorType: ClientErrorType;
  frames: ClientErrorFrame[];
  group: ClientErrorGroup;
  status?: number;
  sourceTraceId?: string;
}

export const CLIENT_ERROR_BODY_LIMIT = 8192;
export const CLIENT_ERROR_MAX_FRAMES = 5;
export const FRAME_FILE_RE = /^[A-Za-z0-9_-]{1,96}\.m?js$/;
export const FRAME_POS_MAX = 10_000_000;
export const RELEASE_RE = /^(?:[0-9a-f]{40}|unknown)$/;
export const TRACE_ID_RE = /^(?:[0-9a-fA-F]{16}|[0-9a-fA-F]{32})$/;

export function isValidRelease(value: unknown): value is string {
  return typeof value === 'string' && RELEASE_RE.test(value);
}

/** 与 game-server/src/trace-context.ts 的 normalizeTraceId 同规则（纯函数，浏览器可用）。 */
export function normalizeTraceIdValue(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const v = input.trim();
  if (!TRACE_ID_RE.test(v) || /^0+$/.test(v)) return undefined;
  return v.toLowerCase();
}

/** 服务端 fingerprint 固定字段顺序（T-02 / T-03）：缺项用 null。 */
export function clientErrorFingerprintTuple(r: ClientErrorReport): (string | number | null)[] {
  const f = r.frames[0];
  return [
    r.release,
    r.surface,
    r.scene,
    r.kind,
    r.errorType,
    f ? f.file : null,
    f ? f.line : null,
    f ? f.column : null,
    r.status !== undefined ? r.status : null,
    r.group,
  ];
}
