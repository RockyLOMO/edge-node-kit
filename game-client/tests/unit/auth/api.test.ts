import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, NetworkError } from '../../../src/auth/api';
import { CSRF_HEADER, CSRF_VALUE } from '../../../../shared/protocol';

const json = (status: number, body: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('接口客户端', () => {
  it('接口地址从部署根目录解析：站点根目录和子路径都对', () => {
    expect(new ApiClient('http://127.0.0.1:4179/').root).toBe('http://127.0.0.1:4179/api/v1/');
    expect(new ApiClient('http://127.0.0.1:4179/xiaowang/').root).toBe('http://127.0.0.1:4179/xiaowang/api/v1/');
  });

  it('写请求带安全标记、JSON 类型、同源 Cookie，并且不读缓存', async () => {
    const fetchImpl = vi.fn(async () => json(200, { status: 'ok', session: { user: { id: 'u1' } } }));
    const api = new ApiClient('http://x/xiaowang/', { fetchImpl: fetchImpl as unknown as typeof fetch });
    await api.login({ username: 'alice', password: 'secret password' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://x/xiaowang/api/v1/auth/login');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    expect((init.headers as Record<string, string>)[CSRF_HEADER]).toBe(CSRF_VALUE);
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ username: 'alice', password: 'secret password' }));
  });

  it('读请求不带请求体，但同样带安全标记', async () => {
    const fetchImpl = vi.fn(async () => json(200, { characters: [] }));
    const api = new ApiClient('http://x/', { fetchImpl: fetchImpl as unknown as typeof fetch });
    await api.listCharacters();
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)[CSRF_HEADER]).toBe(CSRF_VALUE);
  });

  it('服务端的错误变成 ApiError：带错误码、说明和附加信息', async () => {
    const api = new ApiClient('http://x/', {
      fetchImpl: (async () => json(409, { error: { code: 'VERSION_CONFLICT', message: '云端有更新的版本', details: { serverRevision: 7, deleted: false } } })) as unknown as typeof fetch,
    });
    const error = await api.openCharacter('c1', { sessionId: 'session-open' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'VERSION_CONFLICT', status: 409, message: '云端有更新的版本', details: { serverRevision: 7, deleted: false } });
    expect((error as ApiError).isAuth).toBe(false);
    expect(new ApiError('SESSION_REVOKED', 401, 'x').isAuth).toBe(true);
    expect(new ApiError('AUTH_REQUIRED', 401, 'x').isAuth).toBe(true);
  });

  it('没有登录时 /auth/session 也是 200：session 为 null，revoked 说明是不是被接管的', async () => {
    const api = new ApiClient('http://x/', { fetchImpl: (async () => json(200, { session: null, revoked: true })) as unknown as typeof fetch });
    await expect(api.session()).resolves.toEqual({ session: null, revoked: true });
    const html = new ApiClient('http://x/', { fetchImpl: (async () => new Response('<html>502</html>', { status: 502 })) as unknown as typeof fetch });
    await expect(html.session()).rejects.toMatchObject({ code: 'TEMPORARY_UNAVAILABLE', status: 502 });
  });

  it('连不上服务器是 NetworkError；204 没有内容', async () => {
    const offline = new ApiClient('http://x/', { fetchImpl: (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch });
    await expect(offline.session()).rejects.toBeInstanceOf(NetworkError);
    const empty = new ApiClient('http://x/', { fetchImpl: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
    await expect(empty.logout()).resolves.toBeUndefined();
  });

  it('超时按连不上处理', async () => {
    const slow = new ApiClient('http://x/', {
      timeoutMs: 20,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })) as unknown as typeof fetch,
    });
    await expect(slow.session()).rejects.toBeInstanceOf(NetworkError);
  });

  it('照片：按 sha256 上传原始 PNG，取回时是 Blob', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'PUT' ? json(201, { sha256: 'a'.repeat(64), bytes: 3 }) : new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), { status: 200 }),
    );
    const api = new ApiClient('http://x/', { fetchImpl: fetchImpl as unknown as typeof fetch });
    const headers: Record<string, string> = { 'x-play-session': 'page-1', 'x-writer-epoch': '7', 'x-data-epoch': '3' };
    api.playHeaders = id => id === 'c1' ? headers : {};
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    await expect(api.putPhoto('c1', 'a'.repeat(64), blob)).resolves.toEqual({ sha256: 'a'.repeat(64), bytes: 3 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://x/api/v1/characters/c1/photos/${'a'.repeat(64)}`);
    expect((init.headers as Record<string, string>)['content-type']).toBe('image/png');
    const back = await api.getPhoto('c1', 'a'.repeat(64));
    expect(back.size).toBe(3);
    for (const [path, request] of fetchImpl.mock.calls) {
      expect(path).toBe(url);
      expect(request).toMatchObject({ cache: 'no-store', credentials: 'same-origin', headers });
    }
    await expect(api.getPhoto('c1', '../wrong')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('恢复时变动域和回执请求绑定当前页的三项权限头，其他角色和账号请求不继承', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async url => json(200, String(url).includes('auth/session') ?
      { session: null, revoked: false } : {}));
    const api = new ApiClient('https://x/town/', { fetchImpl });
    const headers: Record<string, string> = { 'x-play-session': 'page-1', 'x-writer-epoch': '7', 'x-data-epoch': '3' };
    api.playHeaders = id => id === 'c1' ? headers : {};
    await api.changes('c1', 8);
    await api.queryReceipts('c1', ['id1']);
    await api.cancelReceipt('c1', { id: 'id2', sessionId: 'page-1', writerEpoch: 7 });
    await api.album('c1', 'next-page');
    await api.getEconomy('c1');
    await api.changes('other', 0);
    await api.session('c1');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://x/town/api/v1/characters/c1/changes?knownVersion=8');
    for (const [, init] of fetchImpl.mock.calls.slice(0, 5)) expect(init).toMatchObject({ cache: 'no-store', headers });
    for (const [, init] of fetchImpl.mock.calls.slice(5)) expect(init?.headers).toEqual({ [CSRF_HEADER]: CSRF_VALUE });
  });

  it('登录和存档请求没有旧 GM 头', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, {}));
    const api = new ApiClient('http://x/', { fetchImpl });
    await api.login({ username: 'alice', password: 'secret password' });
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toEqual({ [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'application/json' });
  });

  it('新来访带已观察的版本，退出不带版本，冲突只通知同步而不自动重试', async () => {
    const observedClock = { effectiveScope: 'global', revision: 5, settingsRevision: 2 } as const;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(409, { error: { code: 'CLOCK_CHANGED', message: '时间已改变' } }))
      .mockResolvedValueOnce(json(200, {}));
    const refreshWorldClock = vi.fn();
    const api = new ApiClient('http://x/', { fetchImpl, refreshWorldClock, clockObservation: () => observedClock });
    await expect(api.recordShopVisit('c1', { mapId: 'bank', action: 'enter' })).rejects.toMatchObject({ code: 'CLOCK_CHANGED' });
    expect(fetchImpl.mock.calls).toHaveLength(1);
    expect(refreshWorldClock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ observedClock });
    await api.recordShopVisit('c1', { mapId: 'bank', action: 'exit' });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).not.toHaveProperty('observedClock');
  });

  it('账号切换后旧请求里的服务端时间不触发校准', async () => {
    let version = 0;
    let bump = false;
    const onServerTime = vi.fn();
    const api = new ApiClient('http://x/', {
      fetchImpl: (async () => {
        if (bump) {
          bump = false;
          version += 1;
        }
        return json(200, { serverTimeMs: 100 + version, characters: [] });
      }) as unknown as typeof fetch,
      onServerTime,
      clockOwner: () => String(version),
    });
    bump = true;
    await expect(api.listCharacters()).resolves.toEqual({ serverTimeMs: 101, characters: [] });
    expect(onServerTime).not.toHaveBeenCalled();
    await expect(api.listCharacters()).resolves.toEqual({ serverTimeMs: 101, characters: [] });
    expect(onServerTime).toHaveBeenCalledWith(101);
  });
});
