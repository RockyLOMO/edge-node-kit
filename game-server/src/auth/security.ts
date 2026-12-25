/**
 * 通用安全措施：响应头、CSRF 检查、登录限流。
 */
import type { FastifyRequest } from 'fastify';
import { CSRF_HEADER, CSRF_VALUE } from '../../../shared/protocol.ts';
import { AppError } from '../errors.ts';

/** 所有响应都带的安全头（接口响应另外加 no-store） */
export function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
  };
}

/**
 * 会改状态的请求必须带自定义头（跨站表单、图片标签都带不了），并且如果带了 Origin，它必须和当前站点一致。
 * Cookie 是 SameSite=Lax，再加这两道，别的网站发不出带会话的写请求。
 */
export function checkCsrf(request: FastifyRequest): void {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
  if (request.headers[CSRF_HEADER] !== CSRF_VALUE) {
    throw new AppError('CSRF_FAILED', 403, '请求缺少安全标记，请刷新页面后重试');
  }
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') {
    let ok = false;
    try {
      const url = new URL(origin);
      ok = url.host === request.host && url.protocol === `${request.protocol}:`;
    } catch {
      ok = false;
    }
    if (!ok) throw new AppError('CSRF_FAILED', 403, '请求来自其他网站，已拒绝');
  }
}

/** 固定时间窗里的次数限制（进程内，够家庭使用；重启后清零） */
export class RateLimiter {
  private readonly windowMs: number;
  private readonly max: number;
  private readonly hits = new Map<string, number[]>();

  constructor(windowMs: number, max: number) {
    this.windowMs = windowMs;
    this.max = max;
  }

  /** 记一次并返回是否还在限额内 */
  hit(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (!v.some((t) => t > cutoff)) this.hits.delete(k);
    }
    return list.length <= this.max;
  }

  /** 成功后清掉这个键的记录 */
  reset(key: string): void {
    this.hits.delete(key);
  }
}
