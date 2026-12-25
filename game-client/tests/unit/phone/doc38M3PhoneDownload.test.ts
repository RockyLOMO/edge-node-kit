import { describe, expect, it } from 'vitest';
import { phoneNotificationStore } from '../../../src/ui/phone/phoneNotificationStore';
import {
  ResourceLoader,
  computeBackoffDelayMs,
  isPermanentFailure,
  parseRetryAfterMs,
  MAX_BATCH_BACKOFF_MS,
} from '../../../src/ui/platform/preload';

describe('Doc 38 M3: Unified PhoneNotificationStore & Bounded Exponential Backoff Preloader', () => {
  it('T21: PhoneNotificationStore syncs unread/ringing cleanly and isolates characters on switch', () => {
    phoneNotificationStore.setActiveCharacter('char_1', true);
    expect(phoneNotificationStore.isRinging()).toBe(true);
    expect(phoneNotificationStore.effectiveUnreadCount()).toBe(1);

    // 读完归零立刻停止响铃
    phoneNotificationStore.updateInbox('char_1', 0, 5, { welcomeUnread: false, allowVibrate: false });
    expect(phoneNotificationStore.isRinging()).toBe(false);
    expect(phoneNotificationStore.effectiveUnreadCount()).toBe(0);

    // 收到新消息立刻同步响铃
    phoneNotificationStore.updateInbox('char_1', 2, 6, { allowVibrate: false });
    expect(phoneNotificationStore.isRinging()).toBe(true);
    expect(phoneNotificationStore.effectiveUnreadCount()).toBe(2);

    // 切换角色自动清空旧角色未读，绝不串号
    phoneNotificationStore.setActiveCharacter('char_2', false);
    expect(phoneNotificationStore.isRinging()).toBe(false);
    expect(phoneNotificationStore.effectiveUnreadCount()).toBe(0);
    // 旧角色的迟到响应不可污染新角色
    phoneNotificationStore.updateInbox('char_1', 9, 99, { allowVibrate: false });
    expect(phoneNotificationStore.effectiveUnreadCount()).toBe(0);
  });

  it('T22: Backoff schedule is bounded, honors Retry-After, and skips permanent 404s', () => {
    expect(computeBackoffDelayMs(0, { jitterRatio: 0 })).toBe(2000);
    expect(computeBackoffDelayMs(1, { jitterRatio: 0 })).toBe(5000);
    expect(computeBackoffDelayMs(2, { jitterRatio: 0 })).toBe(15000);
    expect(computeBackoffDelayMs(99, { retryAfterMs: 999_999, jitterRatio: 0 })).toBe(MAX_BATCH_BACKOFF_MS);
    expect(parseRetryAfterMs('12')).toBe(12_000);
    expect(isPermanentFailure({ path: 'a.mp3', reason: 'http', status: 404 })).toBe(true);
    expect(isPermanentFailure({ path: 'a.mp3', reason: 'http', status: 429 })).toBe(false);
    expect(isPermanentFailure({ path: 'a.mp3', reason: 'http', status: 503 })).toBe(false);
    expect(isPermanentFailure({ path: 'a.mp3', reason: 'network' })).toBe(false);
  });

  it('T22: loadWithBackoff retries ONLY failed transient tasks, never loops forever, and stops immediately on 404', async () => {
    const hits = new Map<string, number>();
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      const key = url.split('/').pop()!;
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      if (key === 'ok.mp3') return new Response('ok', { status: 200 });
      if (key === 'missing.mp3') return new Response('not found', { status: 404 });
      if (key === 'flaky.mp3') {
        if (n < 2) return new Response('busy', { status: 503, headers: { 'Retry-After': '4' } });
        return new Response('recovered', { status: 200 });
      }
      return new Response('err', { status: 500 });
    };

    const loader = new ResourceLoader({
      base: 'http://127.0.0.1:4179/',
      retries: 0, // 单文件不内嵌重试，让批次退避清晰可测
      fetchImpl: fetchMock,
      cacheStorage: null,
    });

    const waits: number[] = [];
    const res = await loader.loadWithBackoff(
      [
        { path: 'assets/ok.mp3', bytes: 100, version: 'v1', kind: 'voice' },
        { path: 'assets/flaky.mp3', bytes: 100, version: 'v1', kind: 'voice' },
        { path: 'assets/missing.mp3', bytes: 100, version: 'v1', kind: 'voice' },
      ],
      {
        maxBatchRetries: 2,
        sleepImpl: async (ms) => {
          waits.push(ms);
        },
      },
    );

    // ok.mp3 只请求一次，绝不因其他文件失败重拉
    expect(hits.get('ok.mp3')).toBe(1);
    // missing.mp3 是永久 404，绝不自动重试
    expect(hits.get('missing.mp3')).toBe(1);
    // flaky.mp3 首次 503（含 Retry-After: 4），退避后第 2 轮成功
    expect(hits.get('flaky.mp3')).toBe(2);
    expect(waits.length).toBe(1);
    expect(waits[0]).toBeGreaterThanOrEqual(3400); // 4000ms ± 15%
    // 最终准确保留永久 404 失败项，flaky 已重试成功且无死循环
    expect(res.failures.map((f) => f.path)).toEqual(['assets/missing.mp3']);
  });

  it('T22: loadWithBackoff cancels immediately on abort without hanging', async () => {
    const ac = new AbortController();
    const loader = new ResourceLoader({
      base: 'http://127.0.0.1:4179/',
      retries: 0,
      fetchImpl: async () => new Response('fail', { status: 503 }),
      cacheStorage: null,
    });
    const res = await loader.loadWithBackoff(
      [{ path: 'assets/a.mp3', bytes: 10, version: 'v1', kind: 'voice' }],
      {
        maxBatchRetries: 3,
        signal: ac.signal,
        sleepImpl: async (_ms, sig) => {
          ac.abort();
          if (sig?.aborted) throw new DOMException('aborted', 'AbortError');
        },
      },
    );
    expect(res.cancelled).toBe(true);
  });
});
