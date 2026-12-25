/**
 * 72 号轻量级 TraceId（test-hub 独立交付副本，与 game-server/src/trace-context.ts 同一契约向量）：
 * 只用于日志关联；不导入任何 Hub 专属模块，不新增依赖，不缓存 ID。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

const storage = new AsyncLocalStorage();

export function normalizeTraceId(input) {
  if (typeof input !== 'string') return undefined;
  const value = input.trim();
  if (!/^(?:[0-9a-fA-F]{16}|[0-9a-fA-F]{32})$/.test(value)) return undefined;
  if (/^0+$/.test(value)) return undefined;
  return value.toLowerCase();
}

export function newTraceId() {
  return randomBytes(16).toString('hex');
}

export function runWithTrace(id, fn) {
  return storage.run(normalizeTraceId(id) ?? newTraceId(), fn);
}

export function currentTraceId() {
  return storage.getStore();
}

/** 薄日志前缀辅助：无上下文时不加空前缀。 */
export function traceLogPrefix() {
  const id = currentTraceId();
  return id ? `[traceId=${id}] ` : '';
}
