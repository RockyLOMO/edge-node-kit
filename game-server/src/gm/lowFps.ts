import type { FastifyInstance } from 'fastify';
import {
  GAME_SETTINGS_CONSTRAINTS,
  LOW_FPS_SCENES,
  hasKeys,
  isLowFpsThreshold,
  type LowFpsReport,
} from '../../../shared/gm/gameSettings.ts';
import type { Auth } from '../auth/auth.ts';
import { validationFailed } from '../errors.ts';
import type { GmClock } from './gmClock.ts';
import { isValidRelease } from '../../../shared/gm/clientError.ts';

const REPORT_KEYS = ['scene', 'avgFps', 'minFps', 'durationMs', 'threshold'] as const;
const MAX_DURATION_MS = 120_000;
const MAX_COOLDOWN_ENTRIES = 4096;

export interface LowFpsRateLimiter {
  /** 仅在真正要落日志时调用：冷却内返回 false 且不刷新冷却时间。 */
  hit(userId: string, realNowMs: number): boolean;
}

/** 进程内、有界、无定时器的按用户冷却表（实例在插件外创建，跨 /api/v1 与子路径前缀共享）。 */
export function createLowFpsRateLimiter(): LowFpsRateLimiter {
  const lastLoggedAt = new Map<string, number>();
  const cooldownMs = GAME_SETTINGS_CONSTRAINTS.lowFpsCooldownMs;

  return {
    hit(userId, realNowMs) {
      const previous = lastLoggedAt.get(userId);
      if (previous !== undefined && realNowMs - previous < cooldownMs) return false;

      if (lastLoggedAt.size >= MAX_COOLDOWN_ENTRIES && !lastLoggedAt.has(userId)) {
        for (const [key, timestamp] of lastLoggedAt) {
          if (realNowMs - timestamp >= cooldownMs) lastLoggedAt.delete(key);
        }
        while (lastLoggedAt.size >= MAX_COOLDOWN_ENTRIES) {
          const oldest = lastLoggedAt.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          lastLoggedAt.delete(oldest);
        }
      }
      lastLoggedAt.delete(userId);
      lastLoggedAt.set(userId, realNowMs);
      return true;
    },
  };
}

/** 严格白名单与类型/范围校验，不走 schema 以免 Fastify/AJV 自动转换字符串数字或剥离字段。 */
function parseLowFpsReport(body: unknown): LowFpsReport {
  if (!hasKeys(body, REPORT_KEYS, ['release'])) throw validationFailed();
  const { scene, avgFps, minFps, durationMs, threshold, release } = body;
  if (Object.hasOwn(body, 'release') && !isValidRelease(release)) throw validationFailed();
  if (typeof scene !== 'string' || !(LOW_FPS_SCENES as readonly string[]).includes(scene)) throw validationFailed();
  if (typeof avgFps !== 'number' || !Number.isFinite(avgFps)
      || typeof minFps !== 'number' || !Number.isFinite(minFps)) throw validationFailed();
  if (!isLowFpsThreshold(threshold)) throw validationFailed();
  if (minFps < 0 || minFps > avgFps || avgFps >= threshold) throw validationFailed();
  if (typeof durationMs !== 'number' || !Number.isInteger(durationMs)
      || durationMs < GAME_SETTINGS_CONSTRAINTS.lowFpsDurationMs || durationMs > MAX_DURATION_MS) throw validationFailed();
  return { scene: scene as LowFpsReport['scene'], avgFps, minFps, durationMs, threshold, ...(Object.hasOwn(body, 'release') ? { release: release as string } : {}) };
}

export interface LowFpsRouteDeps {
  auth: Auth;
  gm: GmClock;
  limiter: LowFpsRateLimiter;
  /** 必须传上层 app.log（非路由静默子 logger），避免 logLevel:'silent' 把告警本身吞掉。 */
  logger: FastifyInstance['log'];
  nowMs?: () => number;
}

export function lowFpsRoutes(app: FastifyInstance, deps: LowFpsRouteDeps): void {
  const { auth, gm, limiter, logger, nowMs } = deps;
  app.post('/diagnostics/low-fps', { bodyLimit: 1024, logLevel: 'silent' }, async (request, reply) => {
    const userId = auth.require(request).userId;
    const report = parseLowFpsReport(request.body);
    const realNowMs = (nowMs ?? Date.now)();
    const diagnostics = gm.read(userId, realNowMs).settings.diagnostics;

    // 开关关闭、阈值已过时：静默 204，不写日志也不占用冷却。
    if (!diagnostics.lowFpsReport || report.threshold !== diagnostics.lowFpsThreshold) {
      return reply.status(204).send();
    }
    if (!limiter.hit(userId, realNowMs)) return reply.status(204).send();

    const { scene, avgFps, minFps, durationMs, threshold } = report;
    const release = report.release ?? 'unknown';
    const severity = avgFps < 25 ? 'severe' : 'low';
    // 只写白名单场景与指标，绝不展开请求体，也不携带 userId/IP/会话等身份信息；severity 仅写日志时按 avgFps<25 推算。
    logger.warn({ event: 'low_fps', scene, avgFps, minFps, durationMs, threshold, release, severity }, 'low_fps');
    return reply.status(204).send();
  });
}
