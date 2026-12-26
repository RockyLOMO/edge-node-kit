import { afterEach, describe, expect, it, vi } from 'vitest';
import { inheritedClock, type ClockState, type WorldClockSnapshot } from '../../../../shared/gm/gmClock';
import { DEFAULT_GAME_SETTINGS, isLowFpsThreshold } from '../../../../shared/gm/gameSettings';
import { worldClock, WorldClockService } from '../../../src/core/scene/clock/worldClock';
import { WorldClockSync } from '../../../src/core/gm/gmClock';
import { ServerWallClock, VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { SceneScope } from '../../../src/ui/scope';
import { isRenderDiagnosticsEnabled } from '../../../src/ui/scene/rendering/renderDiagnostics';
import { mountGameFps } from '../../../src/ui/scene/platform/gameFps';
import { LowFpsEpisodes, buildRelease, reportScene } from '../../../src/ui/scene/platform/lowFps';
import type { Game } from '../../../src/game';

const real = Date.UTC(2026, 11, 22, 12);
const world = real - 10 * 3_600_000;
const fixed: ClockState = { scopeKey: 'global', revision: 2, mode: 'fixed', anchorRealMs: real, anchorWorldMs: world, expiresRealMs: real + 900_000 };
function snapshot(values: Partial<WorldClockSnapshot> = {}): WorldClockSnapshot {
  return {
    serverTimeMs: real, worldTimeMs: world, global: fixed, self: null, effectiveScope: 'global',
    settings: DEFAULT_GAME_SETTINGS, settingsRevision: 0, driverRevision: 0,
    hoursRevisions: { supermarket: 0, bank: 0, hair_salon: 0, bus_company: 0, boutique: 0 },
    ...values,
  };
}

describe('游戏世界时钟', () => {
  afterEach(() => vi.useRealTimers());

  it('低帧按未取整的窗口判定，满三秒上报一次，须恢复并冷却六十秒才能再次上报', () => {
    const episodes = new LowFpsEpisodes();
    const low = (now: number) => episodes.observe('home', 40, 20, 500.5, now);
    // 39.96 FPS rounds to 40 in the HUD, but still qualifies. Exactly 40 interrupts it.
    for (let i = 1; i <= 5; i++) expect(low(i * 500.5)).toBeNull();
    expect(episodes.observe('home', 40, 20, 500, 3003)).toBeNull();
    for (let i = 1; i <= 5; i++) expect(low(3003 + i * 500.5)).toBeNull();
    expect(low(6006)).toEqual({ scene: 'home', avgFps: 120_000 / 3003, minFps: 20_000 / 500.5, durationMs: 3003, threshold: 40 });
    for (let i = 1; i <= 130; i++) expect(low(6006 + i * 500.5)).toBeNull();
    expect(episodes.observe('home', 40, 25, 500, 72_000)).toBeNull();
    for (let i = 1; i <= 5; i++) expect(low(72_000 + i * 500.5)).toBeNull();
    expect(low(75_003)?.durationMs).toBe(3003);
    expect(episodes.observe('home', 40, 20, 500, 75_503)).toBeNull();
    for (let i = 1; i < 119; i++) expect(episodes.observe('home', 40, 15, 500, 75_503 + i * 500)).toBeNull();
    expect(episodes.observe('home', 40, 15, 500, 135_003)?.durationMs).toBe(59_500);
  });

  it('A-01 补强：40/38 FPS 精确窗口、2999/3000ms、持续低帧 2 分钟只报一次、恢复后 59999/60000ms 冷却与 10/60 阈值', () => {
    // 阈值 10/60 合法，9/61 非法
    expect(isLowFpsThreshold(10)).toBe(true);
    expect(isLowFpsThreshold(60)).toBe(true);
    expect(isLowFpsThreshold(9)).toBe(false);
    expect(isLowFpsThreshold(61)).toBe(false);

    // 6 个 500ms 窗口各 19 帧 = 38 FPS（严格低于 40）→ 第 6 个窗口触发一次，avgFps = 38
    const ep38 = new LowFpsEpisodes();
    for (let i = 1; i <= 5; i++) expect(ep38.observe('home', 40, 19, 500, i * 500)).toBeNull();
    const r38 = ep38.observe('home', 40, 19, 500, 3000);
    expect(r38).not.toBeNull();
    expect(r38!.avgFps).toBeCloseTo(38, 6);
    expect(r38!.minFps).toBeCloseTo(38, 6);
    // 任一窗口 20 帧即 40 FPS 清空累计，不触发
    const ep40 = new LowFpsEpisodes();
    for (let i = 1; i <= 5; i++) ep40.observe('home', 40, 19, 500, i * 500);
    expect(ep40.observe('home', 40, 20, 500, 3000)).toBeNull();

    // 累计 2999 ms 不报，达到 ≥3000 ms 才报（每窗口 elapsedMs 均 >= 500 且 < 3500 的完整窗口）
    const epB = new LowFpsEpisodes();
    for (const [i, wMs] of [500, 500, 500, 500, 999].entries()) {
      expect(epB.observe('home', 40, 10, wMs, (i + 1) * 600)).toBeNull();
    }
    expect(epB.observe('home', 40, 10, 500, 3600)).not.toBeNull();

    // 持续低帧连续 2 分钟只报 1 次（未恢复不重复报）
    const epC = new LowFpsEpisodes();
    const reports: unknown[] = [];
    for (let i = 1; i <= 240; i++) {
      const r = epC.observe('home', 40, 10, 500, i * 500);
      if (r) reports.push(r);
    }
    expect(reports).toHaveLength(1);

    // 恢复后 59999 ms 仍不报，60000 ms 恰好允许再报（首报 t=3000，nextAllowed = 63000）
    const epD = new LowFpsEpisodes();
    let firstReport: unknown = null;
    for (let i = 1; i <= 6; i++) {
      const r = epD.observe('home', 40, 10, 500, i * 500);
      if (r) firstReport = r;
    }
    expect(firstReport).not.toBeNull(); // 6×500ms = 3000ms 首报 now=3000
    expect(epD.observe('home', 40, 40, 500, 3500)).toBeNull(); // 恢复窗口 >= 阈值重新武装
    for (let now = 4000; now <= 62000; now += 500) {
      expect(epD.observe('home', 40, 10, 500, now)).toBeNull();
    }
    expect(epD.observe('home', 40, 10, 500, 62_999)).toBeNull(); // 距首报 59999 ms
    const afterCooldown = epD.observe('home', 40, 10, 500, 63_000); // 距首报 60000 ms
    expect(afterCooldown).not.toBeNull();
  });

  it('切图、无效输入和改阈值不会拼接低帧，按完整窗口加权，场景名限定在白名单', () => {
    const episodes = new LowFpsEpisodes();
    expect(reportScene('private/url?name=secret')).toBe('other');
    expect(reportScene('kitchen')).toBe('kitchen');
    let now = 0;
    for (const threshold of [10, 60, 40, 10.1, 9, 61, NaN]) {
      for (let i = 0; i < 5; ++i) expect(episodes.observe('home', threshold, 4, 500, now += 500)).toBeNull();
    }
    for (const scene of ['home', 'phone'] as const) {
      for (let i = 0; i < 5; ++i) expect(episodes.observe(scene, 40, 15, 500, now += 500)).toBeNull();
    }
    const report = episodes.observe('phone', 40, 10, 510.9, now + 510.9);
    expect(report?.minFps).toBeCloseTo(10_000 / 510.9);
    expect(report?.avgFps).toBeCloseTo(85_000 / 3010.9);
    expect(report).toMatchObject({ scene: 'phone', threshold: 40, durationMs: 3010 });
  });

  it('帧数与低帧上报共用一个轻量采样，前后台、改阈值、关闭和换图不泄漏、不误报或重试', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let handle = 0;
    const badge = { textContent: '', setAttribute: vi.fn(), getAttribute: () => null, remove: vi.fn() };
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible', createElement: () => badge, body: { appendChild: vi.fn() },
      hasFocus: () => true, getElementById: () => null,
    });
    const win = new EventTarget();
    const network = { onLine: true };
    const account = { canSync: true, user: { id: 'never-send' }, api: { root: 'https://example.invalid/xiaowang/api/v1/' },
      subscribe: () => () => undefined };
    const game = { sessionGeneration: 1, hasProfile: true, account } as unknown as Game;
    const post = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', network);
    vi.stubGlobal('window', win);
    vi.stubGlobal('fetch', post);
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++handle, fn); return handle; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const frame = (now: number) => {
      expect(frames.size).toBe(1);
      const callback = frames.get(handle)!;
      frames.clear();
      callback(now);
    };
    const publish = (fps: boolean, settingsRevision: number, lowFpsReport = false, lowFpsThreshold = 40) => worldClock.accept(snapshot({
      settingsRevision, settings: { ...DEFAULT_GAME_SETTINGS, diagnostics: {
        ...DEFAULT_GAME_SETTINGS.diagnostics, fps, lowFpsReport, lowFpsThreshold,
      } },
    }));
    const scope = new SceneScope();
    try {
      worldClock.resetSession();
      mountGameFps(scope, game, 'home');
      const activeSize = scope.size;
      expect(isRenderDiagnosticsEnabled()).toBe(false);
      expect(doc.body.appendChild).toHaveBeenCalledOnce();
      frame(1000);
      frame(1100);
      frame(1100);
      expect(badge.textContent).toBe('FPS —');
      frame(1500);
      expect(badge.textContent).toBe('FPS 4');
      for (let i = 0; i < 3; ++i) {
        doc.visibilityState = 'hidden';
        doc.dispatchEvent(new Event('visibilitychange'));
        expect(frames.size).toBe(0);
        doc.visibilityState = 'visible';
        doc.dispatchEvent(new Event('visibilitychange'));
        expect(badge.textContent).toBe('FPS —');
        expect(scope.size).toBe(activeSize);
        expect(frames.size).toBe(1);
      }
      frame(100000);
      for (let i = 1; i <= 25; ++i) frame(100000 + i * 20);
      expect(badge.textContent).toBe('FPS 50');
      expect(publish(false, 1)).toBe(true);
      expect(frames.size).toBe(0);
      expect(badge.remove).toHaveBeenCalled();
      expect(publish(true, 0)).toBe(false);
      expect(frames.size).toBe(0);
      expect(publish(true, 2)).toBe(true);
      expect(scope.size).toBe(activeSize);
      expect(frames.size).toBe(1);
      expect(isRenderDiagnosticsEnabled()).toBe(false);
      let at = 101_000;
      const advance = (ms: number, dt = 50) => { for (let i = 0; i < ms; i += dt) frame(at += dt); };
      frame(at);
      advance(3500);
      expect(badge.textContent).toBe('FPS 20');
      expect(post).not.toHaveBeenCalled();
      expect(publish(false, 3, true)).toBe(true);
      frame(at += 1);
      advance(2500);
      win.dispatchEvent(new Event('blur'));
      expect(frames.size).toBe(0);
      win.dispatchEvent(new Event('focus'));
      frame(at += 60_000);
      advance(2500);
      expect(publish(false, 4, true, 30)).toBe(true);
      frame(at += 50);
      advance(2500);
      network.onLine = false;
      win.dispatchEvent(new Event('offline'));
      expect(frames.size).toBe(0);
      network.onLine = true;
      win.dispatchEvent(new Event('online'));
      frame(at += 1);
      advance(2500);
      frame(at += 4000);
      advance(2500);
      expect(post).not.toHaveBeenCalled();
      advance(500);
      expect(post).toHaveBeenCalledOnce();
      const [url, init] = post.mock.calls[0];
      expect(String(url)).toBe('https://example.invalid/xiaowang/api/v1/diagnostics/low-fps');
      expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', credentials: 'same-origin',
        redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-dreamtown-request': '1' } });
      expect(JSON.parse(init.body)).toEqual({ scene: 'home', avgFps: 20, minFps: 20, durationMs: 3000, threshold: 30, release: buildRelease() });
      advance(3500);
      scope.dispose();
      const next = new SceneScope();
      try {
        mountGameFps(next, game, 'town');
        frame(at += 1);
        advance(500, 20);
        advance(3000);
        expect(post).toHaveBeenCalledOnce();
        expect(isRenderDiagnosticsEnabled()).toBe(false);
      } finally {
        next.dispose();
      }
      publish(false, 5);
      publish(true, 6);
      expect(frames.size).toBe(0);
      expect(scope.size).toBe(0);
    } finally {
      scope.dispose();
      worldClock.resetSession();
      vi.unstubAllGlobals();
    }
  });

  it('个人失效后回到全服，真实墙钟和可见累计时间独立，重复采样不重复通知', () => {
    let mono = 0;
    const c = new WorldClockService(() => mono, () => real);
    const changes = vi.fn();
    c.onClockChange(changes);
    const self: ClockState = { ...fixed, scopeKey: 'user:test', revision: 1, mode: 'run', expiresRealMs: real + 90_000 };
    c.accept(snapshot({ self }));
    mono = 89_999;
    expect(c.now()).toBe(world + mono);
    const wall = new ServerWallClock(real, () => c.now());
    const visible = new VisibleScopeClock(true);
    wall.advanceWallMs(mono);
    visible.advanceVisible(3000);
    expect(wall.nowMs()).toBe(real + mono);
    expect(visible.elapsedMs()).toBe(3000);
    mono = 90_000;
    expect(c.now()).toBe(world);
    expect(c.accept(snapshot({ serverTimeMs: real + mono, self }))).toBe(true);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(c.syncing).toBe(false);
    mono = 900_001;
    expect(c.now()).toBe(real + mono);
    expect(c.syncing).toBe(true);
  });

  it('拒绝旧采样和任一落后的版本，去除权限后个人覆盖立即失效', () => {
    const c = new WorldClockService(() => 0, () => real - 1);
    const self = { ...fixed, scopeKey: 'user:test', revision: 3 };
    expect(c.accept(snapshot({ self, settingsRevision: 2 }))).toBe(true);
    expect(c.accept(snapshot({ self: inheritedClock('user:test', 2), serverTimeMs: real + 2, settingsRevision: 2 }))).toBe(false);
    expect(c.accept(snapshot({ self, serverTimeMs: real - 1, settingsRevision: 2 }))).toBe(false);
    expect(c.accept(snapshot({ self, settingsRevision: 1 }))).toBe(false);
    expect(c.accept(snapshot({ self: null, serverTimeMs: real + 1, settingsRevision: 2 }))).toBe(true);
    expect(c.observation()?.effectiveScope).toBe('global');
  });

  it('账号切换丢弃旧响应，前台每五秒单飞，隐藏停止', async () => {
    vi.useFakeTimers();
    const c = new WorldClockService(() => performance.now(), () => real);
    let finishOld: (value: WorldClockSnapshot) => void = () => undefined;
    const read = vi.fn<() => Promise<WorldClockSnapshot>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValue(snapshot({ self: null, global: inheritedClock('global') }));
    const status = vi.fn();
    const sync = new WorldClockSync(c, read, status);
    const old = sync.update('old', true);
    expect(sync.refresh()).toBe(old);
    await sync.update('new', true);
    finishOld(snapshot({ self: { ...fixed, scopeKey: 'user:old' } }));
    await old;
    expect(c.now()).toBe(real);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(status).toHaveBeenLastCalledWith(true);
    const count = read.mock.calls.length;
    await sync.update('new', false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(count);
    read.mockResolvedValue(snapshot({ self: null, global: inheritedClock('global') }));
    await sync.update('new', true, true);
    expect(status).toHaveBeenLastCalledWith(false);
    expect(read).toHaveBeenCalledTimes(count + 1);
    await sync.update(null, false);
  });
});
