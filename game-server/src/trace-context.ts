/**
 * 72 号轻量级 TraceId（仅日志关联，非分布式追踪平台）：
 * 32 位小写十六进制（接受外部 16 或 32 位 hex 统一转小写），基于 AsyncLocalStorage 隔离并发异步上下文。
 * 不新增依赖、不做全零/空串兼容、不写持久化。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

const storage = new AsyncLocalStorage<string>();

/** 只接受 16 或 32 位十六进制且非全零；非法输入返回 undefined（调用方生成新值），不回显原值。 */
export function normalizeTraceId(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const value = input.trim();
  if (!/^(?:[0-9a-fA-F]{16}|[0-9a-fA-F]{32})$/.test(value)) return undefined;
  if (/^0+$/.test(value)) return undefined;
  return value.toLowerCase();
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function runWithTrace<T>(id: string, fn: () => T): T {
  const normalized = normalizeTraceId(id) ?? newTraceId();
  return storage.run(normalized, fn);
}

export function currentTraceId(): string | undefined {
  return storage.getStore();
}
