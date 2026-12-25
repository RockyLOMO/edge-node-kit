/** 45 号 §2：一次端到端运行独占的临时目录（纯函数 + 文件系统）。实现见 run-resources.mjs。 */
export const RUN_PREFIX: string;
export const DEFAULT_ORPHAN_AGE_MS: number;
export const CLEANUP_DEFERRED_MARK: string;
/** Windows 的路径上限（260 个字符） */
export const WINDOWS_PATH_LIMIT: number;
/** Chrome 的 Cache Storage 在 profile 目录下面还要再占的字符数（最长的一条路径） */
export const CHROME_CACHE_STORAGE_OVERHEAD: number;
/** 持久化 profile 目录最多能有多少个字符（Windows）；再长 Chrome 的缓存和 Service Worker 就写不进去 */
export const MAX_PROFILE_DIR_LENGTH: number;
export function formatDeferred(item: { path: string; code: string; detail?: string }): string;

export interface RunIdentity {
  id: string;
  owner: string;
  key: string;
  /** scratch 根（系统临时目录，或显式配置的 E2E_SCRATCH_ROOT） */
  scratch: string;
  root: string;
}
export interface ProcessRecord {
  pid: number;
  host: string;
  processStartedAt: number;
}
export interface CleanupReport {
  removed: boolean;
  deferred: Array<{ path: string; code: string; detail?: string }>;
}
export interface OrphanReport {
  removed: string[];
  deferred: Array<{ path: string; code: string }>;
  kept: Array<{ path: string; reason: string }>;
}

/** 测试专用根：显式配置了 E2E_SCRATCH_ROOT 就用它，否则用系统临时目录 */
export function scratchRoot(env?: Record<string, string | undefined>): string;
/** 本次运行的身份和它独占的目录；身份不合法直接抛错 */
export function runIdentity(env?: Record<string, string | undefined>): RunIdentity;
export function assertContained(scratch: string, path: string): void;
/** 建好（或认领）本次运行的目录；归属对不上就抛错 */
export function ensureRunRoot(identity: RunIdentity): RunIdentity;
/** 运行入口认领目录：记下持有者进程，孤儿扫描只回收确认已退出的目录 */
export function claimRun(identity: RunIdentity): RunIdentity;
/** 本次运行里某个资源的独占子目录（已创建）。kind 为 'profiles' 时在 Windows 上检查路径长度，超了抛错 */
export function resourceDir(identity: RunIdentity, kind: string, name: string): string;
export function registerResource(identity: RunIdentity, kind: string, id: string | number, detail?: Record<string, unknown>): string;
export function releaseResource(identity: RunIdentity, kind: string, id: string | number): void;
export function listResources(root: string): Array<ProcessRecord & { kind: string; id: string; createdAt: number; childPid?: number }>;
/** 有界删除：成功返回 null；删不掉返回 { path, code } */
export function removeBounded(path: string): Promise<{ path: string; code: string } | null>;
/** 收尾本次运行：先关掉登记的服务 / 上下文，再删运行目录；关不掉或删不掉的记进 deferred */
export function cleanupRun(identity: RunIdentity, options?: { close?: (identity: RunIdentity) => Promise<void> }): Promise<CleanupReport>;
/** 孤儿扫描：只删超过 24 小时、持有者和登记进程都确认已退出的运行目录 */
export function scanOrphans(options?: { scratch?: string; olderThanMs?: number; now?: number }): Promise<OrphanReport>;
