import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  CLIENT_ERROR_BODY_LIMIT,
  CLIENT_ERROR_GROUPS,
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_FRAMES,
  CLIENT_ERROR_SURFACES,
  CLIENT_ERROR_TYPES,
  FRAME_FILE_RE,
  FRAME_POS_MAX,
  clientErrorFingerprintTuple,
  isValidRelease,
  type ClientErrorFrame,
  type ClientErrorGroup,
  type ClientErrorKind,
  type ClientErrorReport,
  type ClientErrorType,
} from '../../../shared/gm/clientError.ts';
import { LOW_FPS_SCENES } from '../../../shared/gm/gameSettings.ts';
import type { Auth } from '../auth/auth.ts';
import { validationFailed } from '../errors.ts';
import { normalizeTraceId } from '../trace-context.ts';

const REQUIRED_KEYS = ['release', 'scene', 'surface', 'kind', 'errorType', 'frames', 'group'] as const;
const ALLOWED_KEYS = [...REQUIRED_KEYS, 'status', 'sourceTraceId'];
const FRAME_KEYS = ['file', 'line', 'column'] as const;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.getPrototypeOf(v) === Object.prototype;
}

/** 严格白名单与类型/范围校验（不走 AJV，拒绝额外键、字符串数字、原 message/stack 等敏感字段）。 */
export function parseClientErrorReport(body: unknown): ClientErrorReport {
  if (!isPlainRecord(body)) throw validationFailed();
  const keys = Object.keys(body);
  if (!REQUIRED_KEYS.every((k) => Object.hasOwn(body, k)) || !keys.every((k) => ALLOWED_KEYS.includes(k))) {
    throw validationFailed();
  }
  const { release, scene, surface, kind, errorType, frames, group, status, sourceTraceId } = body;
  if (!isValidRelease(release)) throw validationFailed();
  if (typeof scene !== 'string' || !(LOW_FPS_SCENES as readonly string[]).includes(scene)) throw validationFailed();
  if (typeof surface !== 'string' || !(CLIENT_ERROR_SURFACES as readonly string[]).includes(surface)) throw validationFailed();
  if (typeof kind !== 'string' || !(CLIENT_ERROR_KINDS as readonly string[]).includes(kind)) throw validationFailed();
  if (typeof errorType !== 'string' || !(CLIENT_ERROR_TYPES as readonly string[]).includes(errorType)) throw validationFailed();
  if (typeof group !== 'string' || !(CLIENT_ERROR_GROUPS as readonly string[]).includes(group)) throw validationFailed();
  if (!Array.isArray(frames) || frames.length > CLIENT_ERROR_MAX_FRAMES) throw validationFailed();
  const cleanFrames: ClientErrorFrame[] = [];
  for (const f of frames) {
    if (!isPlainRecord(f) || Object.keys(f).length !== FRAME_KEYS.length || !FRAME_KEYS.every((k) => Object.hasOwn(f, k))) {
      throw validationFailed();
    }
    if (typeof f.file !== 'string' || !FRAME_FILE_RE.test(f.file)) throw validationFailed();
    if (typeof f.line !== 'number' || !Number.isInteger(f.line) || f.line < 1 || f.line > FRAME_POS_MAX) throw validationFailed();
    if (typeof f.column !== 'number' || !Number.isInteger(f.column) || f.column < 1 || f.column > FRAME_POS_MAX) throw validationFailed();
    cleanFrames.push({ file: f.file, line: f.line, column: f.column });
  }

  const k = kind as ClientErrorKind;
  if (status !== undefined) {
    if (k !== 'api' || typeof status !== 'number' || !Number.isInteger(status) || status < 500 || status > 599) {
      throw validationFailed();
    }
  } else if (k === 'api') {
    // api 类必须带 500–599 原始响应状态码（timeout 是独立 kind，不伪造响应）
    throw validationFailed();
  }

  let cleanSourceTraceId: string | undefined;
  if (sourceTraceId !== undefined) {
    if (k !== 'api' || typeof sourceTraceId !== 'string') throw validationFailed();
    cleanSourceTraceId = normalizeTraceId(sourceTraceId); // 非法值丢弃（不写入日志）
  }

  return {
    release, scene: scene as ClientErrorReport['scene'], surface: surface as ClientErrorReport['surface'], kind: k,
    errorType: errorType as ClientErrorType, frames: cleanFrames, group: group as ClientErrorGroup,
    ...(status !== undefined ? { status: status as number } : {}),
    ...(cleanSourceTraceId !== undefined ? { sourceTraceId: cleanSourceTraceId } : {}),
  };
}

/** 服务端按固定字段顺序序列化后取 SHA-256 前 16 位小写 hex。 */
export function computeClientErrorFingerprint(report: ClientErrorReport): string {
  return createHash('sha256').update(JSON.stringify(clientErrorFingerprintTuple(report))).digest('hex').slice(0, 16);
}

export interface ClientErrorRateLimiter {
  /** 登录按用户每分钟 10 条；匿名按 IP 每分钟 3 条；全局每分钟 120 条；固定分钟窗口 + 有界表。 */
  hit(userId: string | null, ip: string, realNowMs: number): boolean;
}

export const CLIENT_ERROR_LIMITS = Object.freeze({ perUserPerMin: 10, perIpPerMin: 3, globalPerMin: 120, maxKeys: 4096 });

/** 进程内、固定分钟窗口、懒清理的有界计数器（实例在 api 插件外创建，双前缀共享同一实例）。 */
export function createClientErrorLimiter(opts: { maxKeys?: number; globalPerMin?: number } = {}): ClientErrorRateLimiter {
  const counts = new Map<string, { minute: number; count: number }>();
  const maxKeys = opts.maxKeys ?? CLIENT_ERROR_LIMITS.maxKeys;
  const globalPerMin = opts.globalPerMin ?? CLIENT_ERROR_LIMITS.globalPerMin;
  let currentMinute = -1;

  const ensureWindow = (minute: number) => {
    if (minute === currentMinute) return;
    for (const [k, v] of counts) if (v.minute !== minute) counts.delete(k);
    currentMinute = minute;
  };

  return {
    hit(userId, ip, realNowMs) {
      const now = Number.isFinite(realNowMs) ? realNowMs : Date.now();
      const minute = Math.floor(now / 60_000);
      ensureWindow(minute);

      const needed: { key: string; max: number }[] = [
        { key: 'g:', max: globalPerMin },
        userId !== null
          ? { key: `u:${userId}`, max: CLIENT_ERROR_LIMITS.perUserPerMin }
          : { key: `ip:${ip}`, max: CLIENT_ERROR_LIMITS.perIpPerMin },
      ];

      let newKeys = 0;
      for (const n of needed) {
        const cur = counts.get(n.key);
        if (cur && cur.minute === minute) {
          if (cur.count >= n.max) return false;
        } else {
          if (counts.size + newKeys >= maxKeys) return false; // 表满拒绝新键
          newKeys += 1;
        }
      }
      for (const n of needed) {
        const cur = counts.get(n.key);
        if (cur && cur.minute === minute) cur.count += 1;
        else counts.set(n.key, { minute, count: 1 });
      }
      return true;
    },
  };
}

export interface ClientErrorRouteDeps {
  auth: Auth;
  limiter: ClientErrorRateLimiter;
  /** 上层 app.log（非 logLevel:silent 路由子 logger） */
  logger: FastifyInstance['log'];
  nowMs?: () => number;
}

export function clientErrorRoutes(app: FastifyInstance, deps: ClientErrorRouteDeps): void {
  const { auth, limiter, logger, nowMs } = deps;
  app.post('/diagnostics/client-error', { bodyLimit: CLIENT_ERROR_BODY_LIMIT, logLevel: 'silent' }, async (request, reply) => {
    const report = parseClientErrorReport(request.body); // 畸形/额外键 → 400（CSRF 在 api preHandler 已先行校验）
    const session = auth.sessionOf(request);
    if (!session) {
      // 匿名仅放行启动诊断三类且 scene=other，其余合法负载静默丢弃（204）
      const allowedKind = report.kind === 'boot' || report.kind === 'script' || report.kind === 'resource';
      if (!allowedKind || report.scene !== 'other') return reply.status(204).send();
    }
    if (!limiter.hit(session ? session.userId : null, request.ip, (nowMs ?? Date.now)())) {
      return reply.status(204).send();
    }
    const fingerprint = computeClientErrorFingerprint(report);
    const { release, scene, surface, kind, errorType, frames, group, status, sourceTraceId } = report;
    // 严禁展开原请求体或附带 userId/IP；traceId 由 logMethod/ALS 绑定本次上报请求 ID，sourceTraceId 保留原请求 ID。
    logger.warn({
      event: 'client_error',
      release, scene, surface, kind, errorType, frames, group, fingerprint,
      ...(status !== undefined ? { status } : {}),
      ...(sourceTraceId !== undefined ? { sourceTraceId } : {}),
    }, 'client_error');
    return reply.status(204).send();
  });
}
