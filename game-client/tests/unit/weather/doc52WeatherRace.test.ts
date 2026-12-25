/**
 * 52 号 R04 / T19：天气运行层会话竞态、城市切换、过期检查点回执与弱网同 commandId 重试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeatherWorldStateDto } from '../../../../shared/protocol';
import { worldClock } from '../../../src/core/scene/clock/worldClock';
import { worldEnvironment } from '../../../src/core/scene/weather/worldEnvironment';
import { WeatherEnvironmentRuntime } from '../../../src/weatherEnvironment';
import type { Game } from '../../../src/game';

const storage = new Map<string, string>();
const fakeWindow = {
  setInterval: globalThis.setInterval.bind(globalThis),
  clearInterval: globalThis.clearInterval.bind(globalThis),
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  },
};
const fakeDocument = {
  visibilityState: 'visible',
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stateDto(overrides: Partial<WeatherWorldStateDto> = {}): WeatherWorldStateDto {
  return {
    serverTimeMs: worldClock.now(),
    dayKey: '2026-12-12',
    usedToday: 0,
    perDay: 2,
    wishDurationMs: 30 * 60_000,
    wish: null,
    environments: [],
    real: null,
    realUnavailable: true,
    pending: false,
    ...overrides,
  };
}

describe('52 号 R04 / T19: WeatherEnvironmentRuntime 竞态与幂等重试', () => {
  let fixedNow = Date.UTC(2026, 11, 12, 2, 0, 0);
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', fakeDocument);
    fixedNow = Date.UTC(2026, 11, 12, 2, 0, 0);
    // 68 号起现实天气有效期走 realNow（不受 GM 世界调时影响），本组不测 GM 偏移，两个时钟一起钉在同一时刻
    vi.spyOn(worldClock, 'now').mockImplementation(() => fixedNow);
    vi.spyOn(worldClock, 'realNow').mockImplementation(() => fixedNow);
    worldEnvironment.close();
  });

  afterEach(() => {
    worldEnvironment.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('A→B→A 重新打开同一角色时，旧代响应不得污染新会话的配额/在线状态，且旧 finally 不清空新 busy', async () => {
    const reqs: Array<{ id: string; city: string | null; d: Deferred<WeatherWorldStateDto> }> = [];
    const game = {
      repo: {
        listMetaKeys: vi.fn(async () => []),
        getMeta: vi.fn(async () => null),
        setMeta: vi.fn(async () => undefined),
      },
      account: {
        api: {
          getWeatherWorld: vi.fn((id: string, city: string | null) => {
            const d = deferred<WeatherWorldStateDto>();
            reqs.push({ id, city, d });
            return d.promise;
          }),
          saveWeatherEnvironment: vi.fn(async () => ({ accepted: true, updatedAt: worldClock.now(), serverTimeMs: worldClock.now() })),
          wishWeather: vi.fn(),
          endWeatherWish: vi.fn(),
        },
      },
    } as unknown as Game;

    const rt = new WeatherEnvironmentRuntime(game);
    const p1 = rt.open('c1');
    await vi.waitFor(() => expect(reqs.length).toBe(1));
    const p2 = rt.open('c2');
    await vi.waitFor(() => expect(reqs.length).toBe(2));
    const p3 = rt.open('c1');
    await vi.waitFor(() => expect(reqs.length).toBe(3));

    // 第一次 c1 的过期响应晚归（带着旧配额 usedToday=2），必须被忽略
    reqs[0].d.resolve(stateDto({ usedToday: 2 }));
    await p1;
    expect(worldEnvironment.snapshot.usedToday).toBe(0);
    expect(rt.online).toBe(false);

    // c2 的过期响应晚归也必须忽略
    reqs[1].d.resolve(stateDto({ usedToday: 2 }));
    await p2;
    expect(worldEnvironment.snapshot.usedToday).toBe(0);

    // 第三次（最新一代）c1 的响应到达，正常生效
    reqs[2].d.resolve(stateDto({ usedToday: 1 }));
    await p3;
    expect(worldEnvironment.snapshot.usedToday).toBe(1);
    expect(rt.online).toBe(true);
    rt.close();
  });

  it('setCity 在旧请求进行中切换城市时，必须发出新城市请求且旧城市响应不得覆盖新城市', async () => {
    const reqs: Array<{ city: string | null; d: Deferred<WeatherWorldStateDto> }> = [];
    const game = {
      repo: { listMetaKeys: vi.fn(async () => []), getMeta: vi.fn(async () => null), setMeta: vi.fn(async () => undefined) },
      account: {
        api: {
          getWeatherWorld: vi.fn((_id: string, city: string | null) => {
            const d = deferred<WeatherWorldStateDto>();
            reqs.push({ city, d });
            return d.promise;
          }),
          saveWeatherEnvironment: vi.fn(async () => ({ accepted: true, updatedAt: worldClock.now(), serverTimeMs: worldClock.now() })),
          wishWeather: vi.fn(),
          endWeatherWish: vi.fn(),
        },
      },
    } as unknown as Game;

    const rt = new WeatherEnvironmentRuntime(game);
    const pOpen = rt.open('c1');
    await vi.waitFor(() => expect(reqs.length).toBe(1));

    // 在首请求仍未返回时把城市切到「北京」
    rt.setCity('北京');
    await vi.waitFor(() => expect(reqs.length).toBe(2));
    expect(reqs[1].city).toBe('北京');

    // 先返回北京（晴），再晚归旧请求（雨）：北京必须胜出
    const nowIso = new Date(worldClock.now()).toISOString();
    reqs[1].d.resolve(stateDto({
      realUnavailable: false,
      real: {
        city: '北京',
        locationMode: 'manual',
        updatedAt: nowIso,
        stale: false,
        normalizedCurrent: { phenomenon: 'clear', intensity: 0, temperatureC: 18, confidence: 'observed', validAt: worldClock.now() },
      } as WeatherWorldStateDto['real'],
    }));
    await vi.waitFor(() => expect(worldEnvironment.snapshot.real?.city).toBe('北京'));

    reqs[0].d.resolve(stateDto({
      realUnavailable: false,
      real: {
        city: '上海',
        locationMode: 'auto',
        updatedAt: nowIso,
        stale: false,
        normalizedCurrent: { phenomenon: 'rain', intensity: 3, temperatureC: 12, confidence: 'observed', validAt: worldClock.now() },
      } as WeatherWorldStateDto['real'],
    }));
    await pOpen;
    expect(worldEnvironment.snapshot.real?.city).toBe('北京');
    expect(worldEnvironment.snapshot.effective.phenomenon).toBe('clear');
    rt.close();
  });

  it('旧检查点回执晚归不得清除同一城市更新后的 dirty 标记', async () => {
    const saveReq = deferred<{ accepted: boolean; updatedAt: number; serverTimeMs: number }>();
    const play = { online: true };
    const game = {
      play,
      repo: { listMetaKeys: vi.fn(async () => []), getMeta: vi.fn(async () => null), setMeta: vi.fn(async () => undefined) },
      account: {
        api: {
          getWeatherWorld: vi.fn(async () => stateDto()),
          saveWeatherEnvironment: vi.fn(() => saveReq.promise),
          wishWeather: vi.fn(),
          endWeatherWish: vi.fn(),
        },
      },
    } as unknown as Game;

    const rt = new WeatherEnvironmentRuntime(game);
    await rt.open('c1');
    const t0 = worldClock.now();
    worldEnvironment.setReal({
      condition: { phenomenon: 'rain', intensity: 2 },
      temperatureC: 15,
      city: '上海',
      cityKey: '上海',
      locationMode: 'auto',
      confidence: 'observed',
      observedAt: t0,
      fetchedAt: t0,
      stale: false,
      validUntil: t0 + 60 * 60_000,
    }, t0);
    fixedNow = t0 + 5 * 60_000;
    worldEnvironment.advanceTo();
    expect(worldEnvironment.dirtyCheckpoints().length).toBe(1);

    play.online = false;
    await rt.checkpoint();
    expect(game.account.api.saveWeatherEnvironment).not.toHaveBeenCalled();
    play.online = true;
    // 发起检查点上传（在途）
    const pCp = rt.checkpoint();
    await vi.waitFor(() => expect(game.account.api.saveWeatherEnvironment).toHaveBeenCalledTimes(1));

    // 上传期间环境又向前推进并变脏（更新了 updatedAt）
    fixedNow = t0 + 10 * 60_000;
    worldEnvironment.advanceTo();
    const newerUpdatedAt = worldEnvironment.dirtyCheckpoints()[0].updatedAt;
    expect(newerUpdatedAt).toBeGreaterThan(t0 + 5 * 60_000);

    // 旧检查点上传成功返回，不能把更新后的 dirty 抹掉
    saveReq.resolve({ accepted: true, updatedAt: t0 + 5 * 60_000, serverTimeMs: t0 + 5 * 60_000 });
    await pCp;
    expect(worldEnvironment.dirtyCheckpoints().length).toBe(1);
    expect(worldEnvironment.dirtyCheckpoints()[0].updatedAt).toBe(newerUpdatedAt);
    rt.close();
  });

  it('祈愿因网络超时失败后，用户重试同一愿望应复用同一个 commandId', async () => {
    const seenIds: string[] = [];
    let attempt = 0;
    const game = {
      repo: { listMetaKeys: vi.fn(async () => []), getMeta: vi.fn(async () => null), setMeta: vi.fn(async () => undefined) },
      account: {
        api: {
          getWeatherWorld: vi.fn(async () => stateDto()),
          saveWeatherEnvironment: vi.fn(async () => ({ accepted: true, updatedAt: worldClock.now(), serverTimeMs: worldClock.now() })),
          wishWeather: vi.fn(async (_id: string, body: { commandId: string }) => {
            seenIds.push(body.commandId);
            attempt++;
            if (attempt === 1) throw new Error('network timeout');
            return stateDto({ usedToday: 1 });
          }),
          endWeatherWish: vi.fn(),
        },
      },
    } as unknown as Game;

    const rt = new WeatherEnvironmentRuntime(game);
    await rt.open('c1');
    const opt = { phenomenon: 'snow', intensity: 2, en: 'Snow', zh: '下雪', icon: '❄️' } as const;
    const r1 = await rt.wish(opt, false);
    expect(r1).toMatchObject({ ok: false, reason: 'offline' });
    const r2 = await rt.wish(opt, false);
    expect(r2).toMatchObject({ ok: true });
    expect(seenIds.length).toBe(2);
    expect(seenIds[0]).toBe(seenIds[1]);
    rt.close();
  });
});
