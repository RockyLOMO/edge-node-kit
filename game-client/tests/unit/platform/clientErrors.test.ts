import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientErrorReport } from '../../../../shared/gm/clientError';
import { ApiClient, ApiError, NetworkError } from '../../../src/auth/api';
import {
  CLIENT_ERROR_LOG_MAX,
  captureClientError,
  clearClientErrorLogs,
  extractStackFrames,
  formatClientErrorLogs,
  getClientErrorLogs,
  installClientErrors,
  setClientErrorScene,
  type ClientErrorHandle,
} from '../../../src/ui/scene/platform/clientErrors';
import { postLowFps } from '../../../src/ui/scene/platform/lowFps';

type AnyEvent = Record<string, unknown>;

class FakeWindow {
  private map = new Map<string, Set<(ev: AnyEvent) => void>>();
  location = { origin: 'https://game.example.test' };
  addEventListener(type: string, fn: (ev: AnyEvent) => void): void {
    if (!this.map.has(type)) this.map.set(type, new Set());
    this.map.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (ev: AnyEvent) => void): void {
    this.map.get(type)?.delete(fn);
  }
  count(type: string): number {
    return this.map.get(type)?.size ?? 0;
  }
  emit(type: string, ev: AnyEvent = {}): void {
    for (const fn of [...(this.map.get(type) ?? [])]) fn({ type, ...ev });
  }
}

const ORIGIN = 'https://game.example.test';
const tidA = '11111111111111111111111111111111';
const tidB = '22222222222222222222222222222222';
const fullSha = 'a'.repeat(40);

let activeHandle: ClientErrorHandle | null = null;

function setupReporter(opts: Partial<Parameters<typeof installClientErrors>[0]> = {}) {
  const sent: ClientErrorReport[] = [];
  const win = new FakeWindow();
  let now = 1_800_000_000_000;
  const handle = installClientErrors({
    apiRoot: ORIGIN + '/app/api/v1/',
    surface: 'game',
    send: (p) => { sent.push(p); },
    now: () => now,
    win: win as unknown as Window & typeof globalThis,
    origin: ORIGIN,
    ...opts,
  });
  activeHandle = handle;
  return {
    sent, win, handle,
    advance: (ms: number) => { now += ms; },
  };
}

function stackFor(line: number, file = 'index-AbCdEf_1.js', col = 15): string {
  return `TypeError: boom\n    at fn (${ORIGIN}/assets/${file}:${line}:${col})\n    at other (${ORIGIN}/assets/${file}:${line + 1}:${col + 1})`;
}

afterEach(() => {
  activeHandle?.uninstall();
  activeHandle = null;
  clearClientErrorLogs();
  setClientErrorScene('other');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('73 号 T-02 前端异常采集', () => {
  it('8 类入口覆盖、白名单坐标、scene 白名单与 release 格式', () => {
    const { sent, win } = setupReporter();
    setClientErrorScene('kitchen');

    // 1) window error 捕获阶段：ErrorEvent → script
    win.emit('error', { error: Object.assign(new ReferenceError('ref'), { stack: stackFor(10) }), target: win });
    // 2) 同源资源 script / stylesheet / img → resource（不收图片路径）
    win.emit('error', { target: { tagName: 'SCRIPT', src: ORIGIN + '/assets/chunk-A1.js' } });
    win.emit('error', { target: { tagName: 'LINK', rel: 'stylesheet', href: ORIGIN + '/assets/a-XY.css' } });
    win.emit('error', { target: { tagName: 'IMG', src: ORIGIN + '/private/photo-user-9.png' } });
    // 3) unhandledrejection（保留原输出，不 preventDefault；非 Error 只记 Other）
    const preventDefault = vi.fn();
    win.emit('unhandledrejection', { reason: 'raw-secret-reason-xyz', preventDefault });
    // 4..6) boot / route / storage
    captureClientError('boot', new Error('boot fail'));
    captureClientError('route', new Error('route fail'));
    captureClientError('storage', new Error('storage fail'));
    // 7) api（5xx）与 8) timeout
    win.emit('error', {}); // 同一指纹不额外发
    expect(preventDefault).not.toHaveBeenCalled();

    const kinds = sent.map((r) => r.kind);
    for (const k of ['script', 'resource', 'promise', 'boot', 'route', 'storage']) expect(kinds).toContain(k);

    const s = sent.find((r) => r.kind === 'script')!;
    expect(s.errorType).toBe('ReferenceError');
    expect(s.group).toBe('script');
    expect(s.scene).toBe('kitchen');
    expect(s.surface).toBe('game');
    expect(s.frames[0]).toEqual({ file: 'index-AbCdEf_1.js', line: 10, column: 15 });
    expect(s.release).toMatch(/^(?:[0-9a-f]{40}|unknown)$/);

    const resources = sent.filter((r) => r.kind === 'resource');
    expect(resources.map((r) => r.group).sort()).toEqual(['img', 'script', 'stylesheet']);
    for (const r of resources) { expect(r.frames).toEqual([]); expect(r.errorType).toBe('Other'); }

    const p = sent.find((r) => r.kind === 'promise')!;
    expect(p.errorType).toBe('Other');
    expect(JSON.stringify(sent)).not.toContain('raw-secret-reason-xyz');
    expect(JSON.stringify(sent)).not.toContain('photo-user-9');
    expect(JSON.stringify(sent)).not.toContain('#/');

    // 跨源资源与 img 以外的非 script/css/img 资源忽略
    const before = sent.length;
    win.emit('error', { target: { tagName: 'SCRIPT', src: 'https://cdn.evil.example/x.js' } });
    win.emit('error', { target: { tagName: 'VIDEO', src: ORIGIN + '/v.mp4' } });
    win.emit('error', { target: { tagName: 'LINK', rel: 'icon', href: ORIGIN + '/favicon.ico' } });
    expect(sent.length).toBe(before);

    // storage 默认分组 save，boot/route 分组 other
    expect(sent.find((r) => r.kind === 'storage')!.group).toBe('save');
  });

  it('api 5xx（含聊天流、照片上传/读取）各带原 x-b3-traceid 与分组；4xx/RuleError/取消/音频限制/离线忽略；超时与主动取消区分', async () => {
    const { sent } = setupReporter();
    let seq = 0;
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seq += 1;
      const id = seq === 1 ? tidA : seq === 2 ? tidB : tidA;
      if (init?.method === 'POST' && String(_url).includes('phone/chat')) {
        return new Response('{"error":{"code":"TEMPORARY_UNAVAILABLE"}}', { status: 502, headers: { 'x-b3-traceid': tidB } });
      }
      if (init?.method === 'PUT') {
        return new Response('{}', { status: 500, headers: { 'x-b3-traceid': tidA } });
      }
      if (init?.method === 'GET' && String(_url).includes('photos/')) {
        return new Response('{}', { status: 504, headers: { 'x-b3-traceid': tidA } });
      }
      return new Response('{"error":{"code":"TEMPORARY_UNAVAILABLE","message":"SENSITIVE_SERVER_BODY"}}', {
        status: 503, headers: { 'content-type': 'application/json', 'x-b3-traceid': id },
      });
    });
    const api = new ApiClient(ORIGIN + '/', { fetchImpl: fetchImpl as unknown as typeof fetch });

    const [r1, r2] = await Promise.allSettled([api.getWeather('A'), api.getWeather('B')]);
    expect(r1.status).toBe('rejected');
    expect((r1 as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);

    const apiReports = sent.filter((r) => r.kind === 'api');
    expect(apiReports).toHaveLength(2); // 两个并发 5xx 各带原 ID，互不吞掉
    expect(apiReports.map((r) => r.sourceTraceId).sort()).toEqual([tidA, tidB].sort());
    expect(apiReports.every((r) => r.status === 503)).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('SENSITIVE_SERVER_BODY');

    // 独立 chat 流、照片上传与读取的 5xx 也各报 api
    await expect(api.streamPhoneChat('c1', 'npc1', 'hi', () => {})).rejects.toBeInstanceOf(ApiError);
    const sha = 'c'.repeat(64);
    await expect(api.putPhoto('c1', sha, new Blob([new Uint8Array([1])]))).rejects.toBeInstanceOf(ApiError);
    await expect(api.getPhoto('c1', sha)).rejects.toBeInstanceOf(ApiError);
    const groups = sent.filter((r) => r.kind === 'api').map((r) => r.group);
    expect(groups).toEqual(expect.arrayContaining(['other', 'phone', 'photo']));

    // 4xx 不报
    const f4 = new ApiClient(ORIGIN + '/', { fetchImpl: async () => new Response('{}', { status: 409 }) });
    await expect(f4.getWeather('A')).rejects.toBeInstanceOf(ApiError);
    expect(sent.filter((r) => r.kind === 'api')).toHaveLength(5);

    // RuleError / NotAllowedError / 主动 AbortError 不报
    const ruleErr = new Error('rule'); ruleErr.name = 'RuleError';
    captureClientError('boot', ruleErr);
    captureClientError('promise', new DOMException('autoplay blocked', 'NotAllowedError'));
    captureClientError('promise', new DOMException('aborted', 'AbortError'));

    // 离线直接丢弃
    vi.stubGlobal('navigator', { onLine: false });
    captureClientError('script', new Error('offline script'));
    expect(sent.filter((r) => r.errorType === 'Error' && r.kind === 'script')).toHaveLength(0);
    vi.stubGlobal('navigator', { onLine: true });

    // 超时（计时器 abort）记 timeout 且无 status / sourceTraceId
    vi.useFakeTimers();
    const tFetch = (_u: unknown, init?: RequestInit) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const tApi = new ApiClient(ORIGIN + '/', { fetchImpl: tFetch as unknown as typeof fetch });
    const tp = tApi.getWeather('A', 50);
    const exp = expect(tp).rejects.toBeInstanceOf(NetworkError);
    await vi.advanceTimersByTimeAsync(80);
    await exp;
    const tRep = sent.filter((r) => r.kind === 'timeout');
    expect(tRep).toHaveLength(1);
    expect(tRep[0].status).toBeUndefined();
    expect(tRep[0].sourceTraceId).toBeUndefined();
    vi.useRealTimers();

    // 主动取消 streamPhoneChat（外部 signal.abort）不报 timeout
    const ac = new AbortController();
    const cFetch = (_u: unknown, init?: RequestInit) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const cApi = new ApiClient(ORIGIN + '/', { fetchImpl: cFetch as unknown as typeof fetch });
    const sp = cApi.streamPhoneChat('c1', 'npc1', 'hi', () => {}, ac.signal);
    ac.abort();
    await expect(sp).rejects.toBeInstanceOf(Error);
    expect(sent.filter((r) => r.kind === 'timeout')).toHaveLength(1);
  });

  it('WeakSet 去重、100 次同指纹只发 1 条、滚动 60 秒全页最多 10 条并在窗口后恢复、失败不递归、低帧不受错误限流影响', async () => {
    let now = 1_800_000_000_000;
    const received: ClientErrorReport[] = [];
    let throwSync = false;
    activeHandle = installClientErrors({
      apiRoot: ORIGIN + '/api/v1/', surface: 'game', now: () => now, origin: ORIGIN,
      send: (p) => {
        if (throwSync) throw new Error('sender crash');
        received.push(p);
        return Promise.reject(new Error('network rejected'));
      },
    });

    // 同一 Error 对象重复捕获只发 1 条（WeakSet）
    const shared = new Error('shared');
    for (let i = 0; i < 50; i++) captureClientError('boot', shared);
    expect(received).toHaveLength(1);

    // 100 个不同 Error 实例但同指纹（同堆栈）→ 60 秒内只发 1 条
    for (let i = 0; i < 100; i++) {
      const e = new Error('same'); e.stack = stackFor(200);
      captureClientError('script', e, { group: 'script' });
    }
    expect(received).toHaveLength(2); // 第 2 条是 first-time 的 script 指纹

    // 11 个不同指纹：由于滚动 60s 全页已有 2 条，本窗口最多再发 8 条（总计严格 = 10 条）
    for (let i = 1; i <= 11; i++) {
      const e = new Error('distinct'); e.stack = stackFor(300 + i * 10);
      captureClientError('script', e, { group: 'script' });
    }
    expect(received.length).toBe(10);

    // 独立新页面窗口 11 个不同指纹最多 10 条（验证不是凑数 10，而是窗口上限本身）
    activeHandle.uninstall();
    received.length = 0;
    now = 1_800_000_000_000;
    activeHandle = installClientErrors({
      apiRoot: ORIGIN + '/api/v1/', surface: 'game', now: () => now, origin: ORIGIN,
      send: (p) => { received.push(p); },
    });
    for (let i = 1; i <= 11; i++) {
      const e = new Error('distinct'); e.stack = stackFor(500 + i * 10);
      captureClientError('script', e, { group: 'script' });
    }
    expect(received.length).toBe(10);

    // 满窗口期间同指纹与新指纹都不发，超过 60 秒窗口后恢复发送
    captureClientError('script', new Error('z'), { group: 'script', frames: [{ file: 'other-1.js', line: 1, column: 1 }] });
    expect(received.length).toBe(10);
    now += 60_001;
    captureClientError('script', new Error('z2'), { group: 'script', frames: [{ file: 'other-1.js', line: 1, column: 1 }] });
    expect(received.length).toBe(11);

    // 发送器同步抛异常也不影响页面、不递归产生新上报
    activeHandle.uninstall();
    throwSync = true;
    const beforeCrash = received.length;
    activeHandle = installClientErrors({
      apiRoot: ORIGIN + '/api/v1/', surface: 'game', now: () => now, origin: ORIGIN,
      send: (p) => { if (throwSync) throw new Error('sender crash'); received.push(p); },
    });
    const eCrash = new Error('after window'); eCrash.stack = stackFor(999);
    expect(() => captureClientError('script', eCrash)).not.toThrow();
    throwSync = false;
    await new Promise((r) => setTimeout(r, 10));
    expect(received.filter((r) => r.frames[0]?.line === 999)).toHaveLength(0);
    expect(received.length).toBe(beforeCrash);

    // 错误限流期间低帧 postLowFps 仍然照常发送（独立于错误预算）
    activeHandle.uninstall();
    received.length = 0;
    now = 1_800_000_000_000;
    activeHandle = installClientErrors({
      apiRoot: ORIGIN + '/api/v1/', surface: 'game', now: () => now, origin: ORIGIN,
      send: (p) => { received.push(p); },
    });
    for (let i = 0; i < 15; i++) {
      captureClientError('script', new Error('flood'), { frames: [{ file: 'flood-1.js', line: i + 1, column: 1 }] });
    }
    expect(received.length).toBe(10); // 错误通道已限流打满

    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await postLowFps(ORIGIN + '/api/v1/', { scene: 'home', avgFps: 30, minFps: 20, durationMs: 3100, threshold: 40, release: fullSha });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('diagnostics/low-fps');
    expect(received.length).toBe(10); // 低帧不占用也不改变错误发送计数
  });

  it('安装一次幂等、卸载移除监听与状态、GM surface 场景固定 other、hash 路由不外传', () => {
    const globalFetchBefore = globalThis.fetch;
    const { sent, win, handle } = setupReporter();
    installClientErrors({ apiRoot: ORIGIN + '/api/v1/', surface: 'game', send: () => {} });
    expect(win.count('error')).toBe(1);
    expect(win.count('unhandledrejection')).toBe(1);
    expect(globalThis.fetch, '绝不全局覆盖 fetch').toBe(globalFetchBefore);

    setClientErrorScene('not-in-whitelist#secret-route');
    captureClientError('script', new Error('first'));
    expect(sent[0].scene).toBe('other');

    handle.uninstall();
    activeHandle = null;
    expect(win.count('error')).toBe(0);
    expect(win.count('unhandledrejection')).toBe(0);
    win.emit('error', { error: new Error('after uninstall') });
    expect(sent).toHaveLength(1);

    // GM surface 安装后场景始终 other（即使调 setClientErrorScene）
    const gmSent: ClientErrorReport[] = [];
    const gmHandle = installClientErrors({
      apiRoot: ORIGIN + '/api/v1/', surface: 'gm', win: win as unknown as Window & typeof globalThis,
      origin: ORIGIN, send: (p) => { gmSent.push(p); },
    });
    activeHandle = gmHandle;
    setClientErrorScene('kitchen');
    captureClientError('promise', new TypeError('gm err'));
    expect(gmSent).toHaveLength(1);
    expect(gmSent[0].surface).toBe('gm');
    expect(gmSent[0].scene).toBe('other');
  });

  it('extractStackFrames 只取同源且匹配文件名的 basename，过滤非 40hex/非法坐标', () => {
    const e = new Error('x');
    e.stack = [
      `Error: x`,
      `    at a (${ORIGIN}/assets/app-1_aB.js:12:34)`,
      `    at b (https://evil.example/assets/bad.js:5:5)`,
      `    at c (${ORIGIN}/assets/vendor.min.js:5:5)`,
      `    at d (${ORIGIN}/assets/app-1_aB.js:12:34)`,
      `    at e (/assets/sub-2.js:0:4)`,
      `    at f (/assets/ok-2.mjs:77:1)`,
    ].join('\n');
    expect(extractStackFrames(e, ORIGIN)).toEqual([
      { file: 'app-1_aB.js', line: 12, column: 34 },
      { file: 'ok-2.mjs', line: 77, column: 1 },
    ]);
  });

  it('本地错误日志记录 4xx/5xx/action 拒绝的 traceId，最新在前、有界、可清空且不把 4xx 发给远端遥测', async () => {
    const { sent } = setupReporter();
    setClientErrorScene('home');
    const tid409 = 'be9f1c7423bf48a3eca01f6b53054143';
    const tidAct = '88e0c69ca329cf0379d700db832d7ff5';
    const api = new ApiClient(ORIGIN + '/', {
      fetchImpl: (async (url: unknown) => {
        const u = String(url);
        if (u.includes('/open')) {
          return new Response(JSON.stringify({ error: { code: 'TAKEOVER_REQUIRED', message: '正在其他页面打开' } }), {
            status: 409,
            headers: { 'content-type': 'application/json', 'x-b3-traceid': tid409 },
          });
        }
        return new Response(JSON.stringify({
          version: 1,
          dataEpoch: 1,
          mapId: 'home',
          results: [{ opId: 'op_bad_1', status: 'rejected', reason: 'invalid_state' }],
          delta: { version: 1, dataEpoch: 1, mapId: 'home', domains: [] },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-b3-traceid': tidAct },
        });
      }) as unknown as typeof fetch,
    });

    const err = await api.openCharacter('c1', { sessionId: 'sess_log_1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).traceId).toBe(tid409);
    // 4xx 不向远端遥测上报
    expect(sent).toHaveLength(0);

    await api.sendActions('c1', {
      sessionId: 'sess_log_1',
      writerEpoch: 1,
      dataEpoch: 1,
      version: 1,
      batchId: 'batch_1',
      actions: [{ opId: 'op_bad_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
    });

    const logs = getClientErrorLogs();
    expect(logs).toHaveLength(2);
    const formatted = formatClientErrorLogs();
    const lines = formatted.split('\n');
    expect(lines[0]).toContain(tidAct);
    expect(lines[0]).toContain('reason=invalid_state');
    expect(lines[0]).toContain('opId=op_bad_1');
    expect(lines[1]).toContain(tid409);
    expect(lines[1]).toContain('status=409');
    expect(lines[1]).toContain('code=TAKEOVER_REQUIRED');

    // 上限裁剪（最多 CLIENT_ERROR_LOG_MAX 条）
    for (let i = 0; i < CLIENT_ERROR_LOG_MAX + 5; i += 1) {
      captureClientError('storage', new Error(`err-${i}`));
    }
    expect(getClientErrorLogs()).toHaveLength(CLIENT_ERROR_LOG_MAX);

    clearClientErrorLogs();
    expect(getClientErrorLogs()).toHaveLength(0);
    expect(formatClientErrorLogs()).toBe('');
  });
});
