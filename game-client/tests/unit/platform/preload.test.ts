import { describe, expect, it } from 'vitest';
import { ResourceLoader, type LoadTask } from '../../../src/ui/platform/preload';

class FakeCache {
  readonly store = new Map<string, Response>();
  putCalls = 0;
  failPut = false;
  async match(key: string): Promise<Response | undefined> {
    return this.store.get(key);
  }
  async put(key: string, response: Response): Promise<void> {
    this.putCalls += 1;
    if (this.failPut) throw new DOMException('quota', 'QuotaExceededError');
    // 真实的 Cache.put 会把响应体读走；这里也读掉，再存一份新的（match 每次返回新的 Response）
    this.store.set(key, new Response(await response.arrayBuffer()));
  }
  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((url) => ({ url }) as Request);
  }
  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }
}

const fakeStorage = (cache: FakeCache): CacheStorage => ({ open: async () => cache }) as unknown as CacheStorage;
const task = (path: string, bytes = 100, version = 'v1'): LoadTask => ({ path, bytes, version, kind: 'voice' });

/** 记录调用次数和同时在途数量的假 fetch；status 决定返回什么 */
function fakeFetch(behaviour: (url: string, attempt: number) => Response | Error | 'hang' = () => new Response('x')) {
  const state = { calls: [] as string[], inFlight: 0, maxInFlight: 0 };
  const impl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const attempt = state.calls.filter((call) => call === url).length;
    state.calls.push(url);
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    const result = behaviour(url, attempt);
    if (result === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { state.inFlight -= 1; reject(new DOMException('aborted', 'AbortError')); });
      });
    }
    if (result instanceof Error) {
      return new Promise<Response>((_resolve, reject) => setTimeout(() => { state.inFlight -= 1; reject(result); }, 5));
    }
    return new Promise<Response>((resolve) => setTimeout(() => { state.inFlight -= 1; resolve(result); }, 5));
  };
  return { impl: impl as unknown as typeof fetch, state };
}

describe('资源加载器', () => {
  it('全部成功时进度到 100%；第二次全部命中缓存，不再联网', async () => {
    const cache = new FakeCache();
    const { impl, state } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1:4179/xiaowang/', fetchImpl: impl, cacheStorage: fakeStorage(cache), concurrency: 3 });
    const tasks = [task('a.mp3', 10), task('b.mp3', 20), task('c.mp3', 30)];
    const seen: Array<{ done: number; bytesDone: number }> = [];
    const first = await loader.load(tasks, (progress) => seen.push({ done: progress.done, bytesDone: progress.bytesDone }));
    expect(first).toEqual({ failures: [], cancelled: false, cached: 0, fetched: 3 });
    expect(seen[0]).toEqual({ done: 0, bytesDone: 0 });
    expect(seen.at(-1)).toEqual({ done: 3, bytesDone: 60 });
    expect(state.maxInFlight).toBeLessThanOrEqual(3);
    expect(loader.cacheKind).toBe('cache-storage');

    const second = await loader.load(tasks);
    expect(second).toEqual({ failures: [], cancelled: false, cached: 3, fetched: 0 });
    expect(state.calls).toHaveLength(3);
  });

  it('同一个地址只请求一次；并发不超过设定值', async () => {
    const { impl, state } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: null, concurrency: 2 });
    const result = await loader.load([task('a.mp3'), task('a.mp3'), task('b.mp3'), task('c.mp3'), task('d.mp3')]);
    expect(result.failures).toEqual([]);
    expect(state.calls.sort()).toEqual(['http://127.0.0.1/a.mp3', 'http://127.0.0.1/b.mp3', 'http://127.0.0.1/c.mp3', 'http://127.0.0.1/d.mp3']);
    expect(state.maxInFlight).toBeLessThanOrEqual(2);
    expect(loader.cacheKind).toBe('none');
  });

  it('失败按原因分类：404 不重试，5xx 和网络错误重试到上限，超时记为 timeout；重试不重复计数', async () => {
    const { impl, state } = fakeFetch((url) => {
      if (url.endsWith('missing.mp3')) return new Response('', { status: 404 });
      if (url.endsWith('broken.mp3')) return new Response('', { status: 500 });
      if (url.endsWith('offline.mp3')) return new TypeError('Failed to fetch');
      if (url.endsWith('slow.mp3')) return 'hang';
      return new Response('x');
    });
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: null, concurrency: 4, retries: 2, timeoutMs: 30 });
    let last = { total: 0, done: 0, failed: 0 };
    const result = await loader.load([task('ok.mp3'), task('missing.mp3'), task('broken.mp3'), task('offline.mp3'), task('slow.mp3')], (progress) => { last = progress; });
    expect(result.cancelled).toBe(false);
    // 几个任务并行完成，顺序不固定：按路径排序后比较
    expect([...result.failures].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'broken.mp3', reason: 'http', status: 500 },
      { path: 'missing.mp3', reason: 'http', status: 404 },
      { path: 'offline.mp3', reason: 'network', status: undefined },
      { path: 'slow.mp3', reason: 'timeout', status: undefined },
    ]);
    expect(state.calls.filter((url) => url.endsWith('missing.mp3'))).toHaveLength(1);
    expect(state.calls.filter((url) => url.endsWith('broken.mp3'))).toHaveLength(3);
    expect(state.calls.filter((url) => url.endsWith('offline.mp3'))).toHaveLength(3);
    expect(last.done + last.failed).toBe(last.total);
    expect(last.done).toBe(1);
  });

  it('版本变了才重新下载；旧键留着，prune 只清本缓存里不在保留清单里的键', async () => {
    const cache = new FakeCache();
    const { impl, state } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: fakeStorage(cache) });
    await loader.load([task('a.mp3', 10, 'v1'), task('b.mp3', 10, 'v1')]);
    const again = await loader.load([task('a.mp3', 10, 'v2'), task('b.mp3', 10, 'v1')]);
    expect(again).toMatchObject({ cached: 1, fetched: 1 });
    expect(state.calls.filter((url) => url.endsWith('a.mp3'))).toHaveLength(2);
    expect(cache.store.size).toBe(3);
    const keep = new Set([loader.keyOf('a.mp3', 'v2'), loader.keyOf('b.mp3', 'v1')]);
    expect(await loader.prune(keep)).toBe(1);
    expect([...cache.store.keys()].sort()).toEqual([...keep].sort());
  });

  it('外部取消：不再发起新请求，结果标记 cancelled', async () => {
    const { impl, state } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: null, concurrency: 1 });
    const controller = new AbortController();
    const tasks = Array.from({ length: 6 }, (_, index) => task(`${index}.mp3`));
    const pending = loader.load(tasks, undefined, controller.signal);
    setTimeout(() => controller.abort(), 12);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(state.calls.length).toBeLessThan(tasks.length);
  });

  it('clipUrl：缓存里有就返回 object URL，release 之后回收；没有缓存时返回 null', async () => {
    const cache = new FakeCache();
    const { impl } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: fakeStorage(cache) });
    expect(await loader.clipUrl('a.mp3', 'v1')).toBeNull();
    await loader.load([task('a.mp3')]);
    const url = await loader.clipUrl('a.mp3', 'v1');
    expect(url).toMatch(/^blob:/);
    loader.release(url!);
    expect(await loader.clipUrl('a.mp3', 'v2')).toBeNull();

    const plain = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: null });
    expect(await plain.clipUrl('a.mp3', 'v1')).toBeNull();
  });

  it('缓存写入失败（配额不足）后退化成普通预加载，不再返回 object URL', async () => {
    const cache = new FakeCache();
    cache.failPut = true;
    const { impl } = fakeFetch();
    const loader = new ResourceLoader({ base: 'http://127.0.0.1/', fetchImpl: impl, cacheStorage: fakeStorage(cache) });
    const result = await loader.load([task('a.mp3'), task('b.mp3')]);
    expect(result.failures).toEqual([]);
    expect(result.fetched).toBe(2);
    expect(loader.cacheKind).toBe('none');
    expect(await loader.clipUrl('a.mp3', 'v1')).toBeNull();
  });
});
