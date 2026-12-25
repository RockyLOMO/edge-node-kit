/**
 * 资源加载器：预加载当前游玩要用到的文件（选中声音包的全部音频、清单里其他有路径的素材）。
 *
 * - 任务按 URL 去重，同一个地址正在请求时共用一个 Promise；并发固定（默认 6，低配设备 3）；
 * - 每个文件有超时（默认 15 秒）和有限重试（默认 2 次，带退避）；失败按原因分类记录；
 * - 进度优先按字节数（清单里有 bytes），未知体积的按完成的任务数；重试不重复计数；
 * - 浏览器支持 Cache Storage 时，下载的响应按「地址 + 版本」存进本游戏自己的缓存：
 *   之后播放音频直接读缓存（clipUrl 返回 object URL），热启动不再联网；内容或生成参数变了（版本变了）才会重新下载；
 * - 不支持 Cache Storage（或配额不足）时退化成普通 fetch 预热，播放时仍走原来的地址；
 * - 取消：外部 signal 触发后不再发起新请求，正在进行的请求被中止，结果里 cancelled = true。
 *
 * 不做的事：不解码音频、不把整个声包留在 JS 内存里、不申请 Service Worker。
 */

export interface LoadTask {
  /** 相对部署根目录的路径，例如 assets/audio/voice/cori-bright/apple.mp3 */
  path: string;
  /** 已知字节数（清单里的 bytes）；未知时传 0 */
  bytes: number;
  /** 资源版本：内容或生成参数变了才换（语音片段用文本哈希 + 生成签名，其他素材用清单版本） */
  version: string;
  kind: 'voice' | 'file';
}

export interface LoaderProgress {
  total: number;
  done: number;
  failed: number;
  bytesTotal: number;
  bytesDone: number;
}

export type FailureReason = 'http' | 'network' | 'timeout' | 'cache';
export interface LoadFailure {
  path: string;
  reason: FailureReason;
  status?: number;
  retryAfterMs?: number;
}

/** M3 §6.5 / T22：批次级有界指数退避序列（2s → 5s → 15s，上限 60s，带 ±15% 抖动） */
export const DEFAULT_BATCH_BACKOFF_MS: readonly number[] = [2000, 5000, 15000];
export const MAX_BATCH_BACKOFF_MS = 60_000;

export function isPermanentFailure(f: LoadFailure): boolean {
  if (f.reason === 'cache') return true;
  if (f.reason === 'http' && typeof f.status === 'number') {
    if (f.status >= 400 && f.status < 500 && f.status !== 408 && f.status !== 429) return true;
  }
  return false;
}

export function computeBackoffDelayMs(
  retryIndex: number,
  opts?: { retryAfterMs?: number; jitterRatio?: number; random?: () => number },
): number {
  const base = DEFAULT_BATCH_BACKOFF_MS[Math.min(Math.max(0, retryIndex), DEFAULT_BATCH_BACKOFF_MS.length - 1)];
  const floorMs = Math.max(base, opts?.retryAfterMs ?? 0);
  const capped = Math.min(MAX_BATCH_BACKOFF_MS, floorMs);
  const jr = opts?.jitterRatio ?? 0.15;
  const rnd = opts?.random ? opts.random() : Math.random();
  const factor = 1 + (rnd * 2 - 1) * jr;
  return Math.max(500, Math.min(MAX_BATCH_BACKOFF_MS, Math.round(capped * factor)));
}

export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_BATCH_BACKOFF_MS, Math.max(0, Number(trimmed) * 1000));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.min(MAX_BATCH_BACKOFF_MS, Math.max(0, ts - nowMs));
  }
  return undefined;
}

export interface LoadResult {
  failures: LoadFailure[];
  cancelled: boolean;
  /** 命中缓存、没有联网的任务数 */
  cached: number;
  /** 实际下载的任务数 */
  fetched: number;
}

export interface LoaderOptions {
  /** 部署根目录（以 / 结尾的绝对地址） */
  base: string;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  /** 注入便于单测；默认用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 注入便于单测；默认用全局 caches，没有（或不可用）就是 null */
  cacheStorage?: CacheStorage | null;
  cacheName?: string;
}

const DEFAULT_CACHE = 'dreamtown-assets-v1';
/** 缓存键格式版本（见 ResourceLoader.CACHE_KEY_FORMAT） */
const RESOURCE_CACHE_KEY_FORMAT = 1;
/** 「整包已验证」的本机记录：每套声音包一条，值是这一版清单的指纹 */
const PACK_VERIFIED_KEY = 'dreamtown-pack-verified-v1';

export interface ResourceDiagnostics {
  readonly cacheKind: 'cache-storage' | 'none';
  readonly cacheName: string;
  readonly keyFormat: number;
  /** 最近一次整包加载：总段数 / 命中 / 下载 / 失败 / 耗时（毫秒） */
  readonly lastLoad: { readonly total: number; readonly cached: number; readonly fetched: number; readonly failed: number; readonly ms: number } | null;
  /** 这次启动是否因为「整包已验证 + 抽样命中」而跳过了逐段检查 */
  readonly skippedByPackGate: boolean;
  /** 整包就绪信号是否已经给出 */
  readonly ready: boolean;
}

function defaultCacheStorage(): CacheStorage | null {
  try {
    if (typeof caches !== 'undefined' && caches) return caches;
  } catch {
    // 不安全上下文里访问 caches 会抛错：按不支持处理
  }
  return null;
}

export class ResourceLoader {
  /**
   * 缓存键格式版本，对外冻结（43 号 H03 / 44 号 P02）：键 = `绝对地址?v=<hash><gen><version>`，
   * 由 `keyOf(path, version)` 给出。要改格式必须升这个版本号，测试工具按它派生资源缓存键。
   */
  static readonly CACHE_KEY_FORMAT = RESOURCE_CACHE_KEY_FORMAT;
  private readonly base: string;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: CacheStorage | null;
  private readonly cacheName: string;
  private readonly cachePromise: Promise<Cache | null>;
  private readonly objectUrls = new Set<string>();
  /** 写入缓存失败（配额不足等）之后不再用缓存：预加载退化成普通 fetch，播放走原地址 */
  private cacheFailed = false;
  /** 整包就绪信号：显式给出一次，启动门与测试工具都按它判断，不靠猜 */
  private readyFlag = false;
  private readonly readyWaiters: Array<() => void> = [];
  private lastLoad: ResourceDiagnostics['lastLoad'] = null;
  private packGateSkipped = false;

  constructor(options: LoaderOptions) {
    this.base = options.base;
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    // 下载和账号 / 存档接口同一个源：留两条连接给接口，不把 6 条全占满
    this.concurrency = Math.max(1, options.concurrency ?? (cores <= 4 ? 3 : 4));
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.retries = Math.max(0, options.retries ?? 2);
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.storage = options.cacheStorage === undefined ? defaultCacheStorage() : options.cacheStorage;
    this.cacheName = options.cacheName ?? DEFAULT_CACHE;
    this.cachePromise = this.storage ? this.storage.open(this.cacheName).catch(() => null) : Promise.resolve(null);
  }

  /** 缓存实际能不能用：cache-storage = 读写缓存；none = 退化成普通预加载 */
  get cacheKind(): 'cache-storage' | 'none' {
    return this.storage && !this.cacheFailed ? 'cache-storage' : 'none';
  }

  get name(): string {
    return this.cacheName;
  }

  // ───────────────────── 显式就绪信号与只读诊断（43 号 H03 / 44 号 P01–P02） ─────────────────────

  /** 整包资源是否已就绪（加载完成或整包闸门放行后为 true） */
  get ready(): boolean {
    return this.readyFlag;
  }

  /** 等整包就绪；已经就绪立即返回 */
  whenReady(): Promise<void> {
    return this.readyFlag ? Promise.resolve() : new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  /** 给出就绪信号（幂等）：同时在 <html> 上写 data-resources="ready"，页面与测试都能直接读到 */
  markReady(): void {
    if (this.readyFlag) return;
    this.readyFlag = true;
    for (const resolve of this.readyWaiters.splice(0)) resolve();
    if (typeof document !== 'undefined') document.documentElement.setAttribute('data-resources', 'ready');
  }

  /** 只读诊断：缓存种类 / 键格式 / 最近一次加载的数字 / 是否被闸门跳过 / 是否就绪 */
  diagnostics(): ResourceDiagnostics {
    return {
      cacheKind: this.cacheKind,
      cacheName: this.cacheName,
      keyFormat: RESOURCE_CACHE_KEY_FORMAT,
      lastLoad: this.lastLoad,
      skippedByPackGate: this.packGateSkipped,
      ready: this.readyFlag,
    };
  }

  // ───────────────────── 整包版本闸门（暖启动不再逐段查表） ─────────────────────

  /** 这一版清单是否已经整包装好并验证过（本机记录） */
  isPackVerified(voiceId: string, fingerprint: string): boolean {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PACK_VERIFIED_KEY) : null;
      const record = raw ? (JSON.parse(raw) as Record<string, string>) : null;
      return record?.[voiceId] === fingerprint;
    } catch {
      return false;
    }
  }

  markPackVerified(voiceId: string, fingerprint: string): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(PACK_VERIFIED_KEY);
      const record = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      record[voiceId] = fingerprint;
      localStorage.setItem(PACK_VERIFIED_KEY, JSON.stringify(record));
    } catch {
      /* 隐私模式 / 存储被禁用：下次仍然走完整加载 */
    }
  }

  /** 作废「整包已验证」：发现损坏或缺段后，下一次启动重新逐段检查 */
  clearPackVerified(): void {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(PACK_VERIFIED_KEY);
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 抽样确认缓存还在：整包已验证的记录只是本机的一个标记，缓存本身可能被浏览器清掉。
   * 均匀抽几段（默认 8 段）看是否都在；少一段就不放行。
   */
  async probe(tasks: readonly LoadTask[], sampleSize = 8): Promise<boolean> {
    if (!tasks.length) return true;
    const cache = await this.cachePromise;
    if (!cache || this.cacheFailed) return false;
    const count = Math.min(sampleSize, tasks.length);
    for (let i = 0; i < count; i++) {
      const task = tasks[Math.floor((i * tasks.length) / count)];
      const hit = await cache.match(this.keyOf(task.path, task.version)).catch(() => undefined);
      if (!hit || !hit.ok) return false;
    }
    return true;
  }

  /**
   * 作废一段缓存（解码失败 / 长度对不上时调用）：只删这一段，下一次用到时重新下载这一段。
   * 同时作废整包验证记录，下次启动会重新逐段检查一遍。
   */
  async invalidate(path: string, version: string): Promise<void> {
    const cache = await this.cachePromise;
    if (!cache) return;
    try {
      await cache.delete(this.keyOf(path, version));
    } catch {
      /* 删不掉也不影响播放：播放侧会退回原地址 */
    }
    this.clearPackVerified();
  }

  /** 播放时从网络补下来的一段写回缓存（定向恢复：只补这一段） */
  async store(path: string, version: string, bytes: ArrayBuffer): Promise<void> {
    const cache = await this.cachePromise;
    if (!cache || this.cacheFailed || !bytes.byteLength) return;
    try {
      await cache.put(this.keyOf(path, version), new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }));
    } catch {
      /* 配额不足等：留在网络，下次再补 */
    }
  }

  /** 缓存键：地址 + 版本。同一个文件内容变了（版本变了）就是另一个键，旧键由 prune 清理 */
  keyOf(path: string, version: string): string {
    return `${new URL(path, this.base).href}?v=${encodeURIComponent(version)}`;
  }

  /**
   * 整包闸门放行：本机记录说这一版清单已经整包装好，抽样也都在，于是跳过逐段检查与清理。
   * 只读诊断里如实记下「这次是跳过的」，不把跳过伪造成一次加载。
   */
  notePackGateSkipped(taskCount: number): void {
    this.packGateSkipped = true;
    this.lastLoad = { total: taskCount, cached: taskCount, fetched: 0, failed: 0, ms: 0 };
  }

  async load(tasks: LoadTask[], onProgress?: (progress: LoaderProgress) => void, signal?: AbortSignal): Promise<LoadResult> {
    const unique = new Map<string, LoadTask>();
    for (const task of tasks) if (!unique.has(task.path)) unique.set(task.path, task);
    const list = [...unique.values()];
    const progress: LoaderProgress = { total: list.length, done: 0, failed: 0, bytesTotal: list.reduce((sum, task) => sum + task.bytes, 0), bytesDone: 0 };
    const report = () => onProgress?.({ ...progress });
    report();

    const failures: LoadFailure[] = [];
    let cached = 0;
    let fetched = 0;
    let cancelled = false;
    let next = 0;
    const startedAt = Date.now();
    const cache = await this.cachePromise;

    const worker = async (): Promise<void> => {
      while (next < list.length) {
        if (signal?.aborted) { cancelled = true; return; }
        const task = list[next++];
        const key = this.keyOf(task.path, task.version);
        try {
          let hit = cache && !this.cacheFailed ? await cache.match(key).catch(() => undefined) : undefined;
          if (hit && !hit.ok) {
            // 缓存里是一条失败的响应：删掉它，只重取这一段
            hit = undefined;
            await cache?.delete(key).catch(() => undefined);
          }
          if (hit) {
            cached += 1;
          } else {
            const response = await this.fetchWithRetry(task.path, signal);
            if (cache && !this.cacheFailed) {
              try {
                // put 会把响应体读进缓存；之后这个响应不再需要
                await cache.put(key, response);
              } catch {
                // 配额不足等：之后不再用缓存
                this.cacheFailed = true;
                try { await response.body?.cancel(); } catch { /* 已经被 put 读掉或锁定 */ }
              }
            } else {
              await response.arrayBuffer();
            }
            fetched += 1;
          }
          progress.done += 1;
          progress.bytesDone += task.bytes;
        } catch (error) {
          if (signal?.aborted) { cancelled = true; return; }
          progress.failed += 1;
          failures.push({ path: task.path, ...classify(error) });
        }
        report();
      }
    };

    await Promise.all(Array.from({ length: Math.min(this.concurrency, list.length) }, worker));
    this.lastLoad = { total: list.length, cached, fetched, failed: failures.length, ms: Date.now() - startedAt };
    return { failures, cancelled, cached, fetched };
  }

  /**
   * 批次级有界指数退避加载（Doc 38 M3 §6.5 / T22）：
   * - 仅重试失败子集（绝不重拉已成功项）；
   * - 永久错误（400/403/404/cache）或离线立刻停止自动重试；
   * - 支持 Retry-After、有限次数上限（默认 3 次）与前台可见暂停/中止清理。
   */
  async loadWithBackoff(
    tasks: LoadTask[],
    opts?: {
      onProgress?: (progress: LoaderProgress) => void;
      onRetryWait?: (attempt: number, maxAttempts: number, delayMs: number) => void;
      signal?: AbortSignal;
      maxBatchRetries?: number;
      sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
    },
  ): Promise<LoadResult> {
    const maxRetries = Math.max(0, opts?.maxBatchRetries ?? DEFAULT_BATCH_BACKOFF_MS.length);
    const sleep = opts?.sleepImpl ?? delay;
    let remaining = [...tasks];
    let totalCached = 0;
    let totalFetched = 0;
    const permanentFailures: LoadFailure[] = [];
    let lastFailures: LoadFailure[] = [];

    for (let round = 0; round <= maxRetries; round++) {
      if (opts?.signal?.aborted) {
        return { failures: [...permanentFailures, ...lastFailures], cancelled: true, cached: totalCached, fetched: totalFetched };
      }
      const res = await this.load(remaining, opts?.onProgress, opts?.signal);
      totalCached += res.cached;
      totalFetched += res.fetched;
      const roundPermanent = res.failures.filter(isPermanentFailure);
      const retryableFailures = res.failures.filter((f) => !isPermanentFailure(f));
      permanentFailures.push(...roundPermanent);
      lastFailures = retryableFailures;
      if (res.cancelled || retryableFailures.length === 0) {
        return {
          failures: [...permanentFailures, ...lastFailures],
          cancelled: res.cancelled,
          cached: totalCached,
          fetched: totalFetched,
        };
      }
      if (round >= maxRetries) {
        return {
          failures: [...permanentFailures, ...lastFailures],
          cancelled: false,
          cached: totalCached,
          fetched: totalFetched,
        };
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return {
          failures: [...permanentFailures, ...lastFailures],
          cancelled: false,
          cached: totalCached,
          fetched: totalFetched,
        };
      }
      const retryPaths = new Set(retryableFailures.map((f) => f.path));
      remaining = tasks.filter((t) => retryPaths.has(t.path));
      const maxRetryAfter = retryableFailures.reduce((m, f) => Math.max(m, f.retryAfterMs ?? 0), 0);
      const waitMs = computeBackoffDelayMs(round, { retryAfterMs: maxRetryAfter || undefined });
      opts?.onRetryWait?.(round + 1, maxRetries, waitMs);
      try {
        await sleep(waitMs, opts?.signal);
      } catch {
        return { failures: [...permanentFailures, ...lastFailures], cancelled: true, cached: totalCached, fetched: totalFetched };
      }
    }
    return { failures: [...permanentFailures, ...lastFailures], cancelled: false, cached: totalCached, fetched: totalFetched };
  }

  /**
   * 播放用：这段音频已经在缓存里就返回它的 object URL（用完调用 release 回收），否则返回 null，由调用方直接用原地址。
   */
  async clipUrl(path: string, version: string): Promise<string | null> {
    const cache = this.cacheFailed ? null : await this.cachePromise;
    if (!cache || typeof URL.createObjectURL !== 'function') return null;
    try {
      const hit = await cache.match(this.keyOf(path, version));
      if (!hit) return null;
      const url = URL.createObjectURL(await hit.blob());
      this.objectUrls.add(url);
      return url;
    } catch {
      return null;
    }
  }

  /**
   * 供 Web Audio 静音裁剪无停顿串播直接读取缓存字节，避免额外 ObjectURL。
   * 传入 expectedBytes（清单里的字节数）时校验长度：对不上就作废这一段并返回 null，调用方改走网络重取这一段。
   */
  async clipBytes(path: string, version: string, expectedBytes = 0): Promise<ArrayBuffer | null> {
    const cache = this.cacheFailed ? null : await this.cachePromise;
    if (!cache) return null;
    try {
      const hit = await cache.match(this.keyOf(path, version));
      if (!hit || !hit.ok) return null;
      const bytes = await hit.arrayBuffer();
      if (expectedBytes > 0 && bytes.byteLength !== expectedBytes) {
        await this.invalidate(path, version);
        return null;
      }
      return bytes;
    } catch {
      return null;
    }
  }

  release(url: string): void {
    if (!this.objectUrls.delete(url)) return;
    try { URL.revokeObjectURL(url); } catch { /* 已经失效 */ }
  }

  /** 清理本游戏缓存里已经不在 keep 里的键（只动自己的缓存名，不碰别的应用）；返回删掉的数量 */
  async prune(keep: Set<string>): Promise<number> {
    const cache = await this.cachePromise;
    if (!cache || this.cacheFailed) return 0;
    let removed = 0;
    try {
      for (const request of await cache.keys()) {
        if (keep.has(request.url)) continue;
        if (await cache.delete(request.url)) removed += 1;
      }
    } catch {
      return removed;
    }
    return removed;
  }

  private async fetchWithRetry(path: string, signal?: AbortSignal): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (attempt > 0) await delay(300 * 3 ** (attempt - 1), signal);
      const controller = new AbortController();
      let timedOut = false;
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.timeoutMs);
      try {
        const response = await this.fetchImpl(new URL(path, this.base).href, { signal: controller.signal, cache: 'reload' });
        if (!response.ok) {
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
          throw new HttpError(response.status, retryAfterMs);
        }
        return response;
      } catch (error) {
        lastError = timedOut ? new TimeoutError() : error;
        if (signal?.aborted) throw error;
        // 4xx（除了超时和限流）重试也没用，直接失败
        if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    throw lastError;
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${status}`);
    this.name = 'HttpError';
  }
}
class TimeoutError extends Error {
  constructor() {
    super('timeout');
    this.name = 'TimeoutError';
  }
}

function classify(error: unknown): { reason: FailureReason; status?: number; retryAfterMs?: number } {
  if (error instanceof HttpError) return { reason: 'http', status: error.status, retryAfterMs: error.retryAfterMs };
  if (error instanceof TimeoutError || (error instanceof DOMException && error.name === 'TimeoutError')) return { reason: 'timeout' };
  if (error instanceof DOMException && error.name === 'QuotaExceededError') return { reason: 'cache' };
  return { reason: 'network' };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
