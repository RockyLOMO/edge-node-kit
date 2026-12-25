/**
 * 59 号 §6.2 / ED-EVENTS：SceneScope 业务定时事件注册表（ui/scene/serviceEvents.ts）。
 *
 * 覆盖：可选作用域（无 scope / 无时钟 / 已销毁 → null，watch* 空操作）；营业开闭；分钟窗口（班次 / 在岗）；
 * 墙钟截止（任务过期）；可见截止（叫号过号，页面隐藏冻结）；暂停不补发；同 id 替换不重复播报；
 * 监听者 / 读数抛错隔离；scope 销毁自动清空；零轮询（注册表自己不排任何定时器，只由 tick 驱动）。
 * 全部时间注入，不等真实时间。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SceneScope } from '../../../src/ui/scope';
import {
  createServiceTimedEvents,
  createSceneTimedEventsOrNull,
  watchMinuteWindow,
  watchVenueOpen,
  watchVisibleDeadline,
  watchWallDeadline,
  type ServiceTimedEventRegistry,
  type TimedEventClocks,
} from '../../../src/ui/scene/service/serviceEvents';

/** 小镇当地时间（Asia/Shanghai）→ 墙钟毫秒；固定日期避免跨月 / 夏令时干扰 */
const at = (hour: number, minute: number, second = 0): number =>
  Date.parse(
    `2026-12-15T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}+08:00`,
  );

interface Harness {
  readonly scope: SceneScope;
  readonly registry: ServiceTimedEventRegistry;
  readonly state: { wall: number; visible: number; paused: boolean };
  readonly errors: Array<{ id: string; error: unknown }>;
}

function harness(initialWall: number): Harness {
  const scope = new SceneScope();
  const state = { wall: initialWall, visible: 0, paused: false };
  const errors: Array<{ id: string; error: unknown }> = [];
  const clocks: TimedEventClocks = {
    nowWallMs: () => state.wall,
    nowVisibleMs: () => state.visible,
    paused: () => state.paused,
  };
  const registry = createServiceTimedEvents(scope, clocks, {
    onError: (error, id) => errors.push({ error, id }),
  });
  return { scope, registry, state, errors };
}

const openScopes: SceneScope[] = [];
function track(scope: SceneScope): SceneScope {
  openScopes.push(scope);
  return scope;
}

afterEach(() => {
  vi.useRealTimers();
  while (openScopes.length > 0) openScopes.pop()!.dispose();
});

describe('createSceneTimedEventsOrNull：可选作用域', () => {
  it('没有 scope / 没有时钟 / scope 已销毁时返回 null，可用时返回注册表', () => {
    expect(createSceneTimedEventsOrNull(null, { nowWallMs: () => at(9, 0) })).toBeNull();
    expect(createSceneTimedEventsOrNull(undefined, undefined)).toBeNull();

    const alive = track(new SceneScope());
    expect(createSceneTimedEventsOrNull(alive, null)).toBeNull();
    expect(createSceneTimedEventsOrNull(alive, undefined)).toBeNull();

    const registry = createSceneTimedEventsOrNull(alive, { nowWallMs: () => at(9, 0) });
    expect(registry).not.toBeNull();
    expect(registry!.disposed).toBe(false);
    registry!.dispose();
    expect(registry!.disposed).toBe(true);

    const dead = new SceneScope();
    dead.dispose();
    expect(createSceneTimedEventsOrNull(dead, { nowWallMs: () => at(9, 0) })).toBeNull();
  });

  it('四个 watch* 对 null 注册表是空操作（不抛错、不触发、返回空注销函数）', () => {
    const fired: string[] = [];
    const disposers = [
      watchVenueOpen(null, 'bank', () => fired.push('venue'), { fireImmediately: true }),
      watchMinuteWindow(undefined, 'venue:bank:shift:cashier', { from: 540, to: 720 }, () => fired.push('window')),
      watchWallDeadline(null, 'task:t1:expiry', () => at(9, 0), () => fired.push('wall')),
      watchVisibleDeadline(undefined, 'ticket:k1:miss', () => 1000, () => fired.push('visible')),
    ];
    for (const off of disposers) {
      expect(typeof off).toBe('function');
      off();
    }
    expect(fired).toEqual([]);
    // 参数校验不因注册表为空而放过：写错的窗口仍然抛
    expect(() => watchMinuteWindow(null, 'bad', { from: 720, to: 720 }, () => undefined)).toThrow(/window must be/);
  });
});

describe('watchVenueOpen：营业开 / 闭', () => {
  it('按 shared/worldSchedule 的营业表在开门、打烊各触发一次，平时 tick 不触发', () => {
    const h = harness(at(8, 55)); // 银行 09:00–19:00
    track(h.scope);
    const events: string[] = [];
    const off = watchVenueOpen(h.registry, 'bank', (open, ctx) => events.push(`${open ? 'open' : 'closed'}@${ctx.minuteOfDay}`));
    expect(h.registry.has('venue:bank:open')).toBe(true);

    h.state.wall = at(8, 59);
    h.registry.tick();
    expect(events).toEqual([]);

    h.state.wall = at(9, 0);
    h.registry.tick();
    expect(events).toEqual(['open@540']);

    h.registry.tick();
    h.state.wall = at(9, 1);
    h.registry.tick();
    expect(events).toEqual(['open@540']);

    h.state.wall = at(19, 0);
    h.registry.tick();
    expect(events).toEqual(['open@540', 'closed@1140']);

    h.registry.tick();
    h.state.wall = at(23, 59);
    h.registry.tick();
    expect(events).toEqual(['open@540', 'closed@1140']);

    off();
    expect(h.registry.has('venue:bank:open')).toBe(false);
  });

  it('fireImmediately：登记时先报当前状态，之后照常只在变化时触发', () => {
    const h = harness(at(10, 0)); // 银行营业中
    track(h.scope);
    const log: Array<{ open: boolean; prev: unknown }> = [];
    watchVenueOpen(
      h.registry,
      'bank',
      (open) => log.push({ open, prev: null }),
      { fireImmediately: true },
    );
    expect(log.map((e) => e.open)).toEqual([true]); // 登记即报一次
    h.registry.tick();
    expect(log).toHaveLength(1); // 同一状态不再报
    h.state.wall = at(19, 5);
    h.registry.tick();
    expect(log.map((e) => e.open)).toEqual([true, false]);
  });
});

describe('watchMinuteWindow：班次 / 在岗窗口', () => {
  it('[from, to) 内为 true，进窗 / 出窗各触发一次', () => {
    const h = harness(at(8, 50));
    track(h.scope);
    const log: Array<{ inside: boolean; minute: number }> = [];
    watchMinuteWindow(h.registry, 'venue:bank:shift:cashier', { from: 540, to: 720 }, (inside, ctx) =>
      log.push({ inside, minute: ctx.minuteOfDay }),
    );
    expect(h.registry.has('venue:bank:shift:cashier')).toBe(true);

    h.registry.tick(); // 08:50 基线 false
    expect(log).toEqual([]);

    h.state.wall = at(9, 0);
    h.registry.tick();
    expect(log).toEqual([{ inside: true, minute: 540 }]);

    h.state.wall = at(11, 59);
    h.registry.tick();
    expect(log).toHaveLength(1);

    h.state.wall = at(12, 0); // [540, 720)：720 已出窗
    h.registry.tick();
    expect(log).toEqual([
      { inside: true, minute: 540 },
      { inside: false, minute: 720 },
    ]);

    h.state.wall = at(12, 30);
    h.registry.tick();
    expect(log).toHaveLength(2);
  });

  it('非法窗口（from >= to / 越界 / 非有限数）在登记前就抛错', () => {
    const h = harness(at(9, 0));
    track(h.scope);
    expect(() => watchMinuteWindow(h.registry, 'w:a', { from: 600, to: 540 }, () => undefined)).toThrow(/window must be/);
    expect(() => watchMinuteWindow(h.registry, 'w:b', { from: -1, to: 60 }, () => undefined)).toThrow(/window must be/);
    expect(() => watchMinuteWindow(h.registry, 'w:c', { from: 0, to: 1441 }, () => undefined)).toThrow(/window must be/);
    expect(() => watchMinuteWindow(h.registry, 'w:d', { from: Number.NaN, to: 60 }, () => undefined)).toThrow(/window must be/);
    expect(h.registry.size).toBe(0);
  });
});

describe('watchWallDeadline：服务端墙钟截止（任务过期）', () => {
  it('登记时未安排不触发；到点只报一次', () => {
    const h = harness(at(10, 0));
    track(h.scope);
    let deadline: number | null = null;
    const fired: number[] = [];
    watchWallDeadline(h.registry, 'task:t1:expiry', () => deadline, (ctx) => fired.push(ctx.wallNowMs));

    h.registry.tick();
    expect(fired).toEqual([]); // 还没安排

    deadline = at(10, 5);
    h.state.wall = at(10, 4);
    h.registry.tick();
    expect(fired).toEqual([]);

    h.state.wall = at(10, 5);
    h.registry.tick();
    expect(fired).toEqual([at(10, 5)]);

    h.registry.tick();
    h.state.wall = at(10, 6);
    h.registry.tick();
    expect(fired).toHaveLength(1);
  });

  it('登记时已经过点：立刻报一次；同 id 换新截止会重新计时；已到点的同 id 重新登记不重报（先注销再登记）', () => {
    const h = harness(at(10, 10));
    track(h.scope);
    const fired: number[] = [];
    watchWallDeadline(h.registry, 'task:t2:expiry', () => at(10, 5), (ctx) => fired.push(ctx.wallNowMs));
    expect(fired).toEqual([at(10, 10)]);

    // 同 id 换新截止（10:20，还没到）：登记时的 fireImmediately 重读为「未到点」，10:21 到点再报一次
    watchWallDeadline(h.registry, 'task:t2:expiry', () => at(10, 20), (ctx) => fired.push(ctx.wallNowMs));
    h.state.wall = at(10, 21);
    h.registry.tick();
    expect(fired).toEqual([at(10, 10), at(10, 21)]);

    // 换到另一个已经过点的截止（10:25，当前 10:30）：基线已是「到点」，同值不再报
    h.state.wall = at(10, 30);
    h.registry.tick();
    watchWallDeadline(h.registry, 'task:t2:expiry', () => at(10, 25), (ctx) => fired.push(ctx.wallNowMs));
    expect(fired).toEqual([at(10, 10), at(10, 21)]);

    // 先注销再登记：基线清掉，重新立刻报一次当前已到点
    expect(h.registry.unregister('task:t2:expiry')).toBe(true);
    const rearmed: number[] = [];
    watchWallDeadline(h.registry, 'task:t2:expiry', () => at(10, 25), (ctx) => rearmed.push(ctx.wallNowMs));
    expect(rearmed).toEqual([at(10, 30)]);
  });

  it('墙钟是非有限数时整轮跳过（登记不抛、tick 不误报到点）', () => {
    const h = harness(Number.NaN);
    track(h.scope);
    const fired: number[] = [];
    expect(() => watchWallDeadline(h.registry, 'task:t3:expiry', () => at(10, 0), () => fired.push(1))).not.toThrow();
    expect(fired).toEqual([]);
    expect(() => h.registry.tick()).not.toThrow();
    expect(fired).toEqual([]);

    // 时钟恢复后：先建基线（还没到点不报），到点再报
    h.state.wall = at(9, 0);
    h.registry.tick();
    expect(fired).toEqual([]);
    h.state.wall = at(10, 1);
    h.registry.tick();
    expect(fired).toEqual([1]);
  });
});

describe('watchVisibleDeadline：可见时钟截止（叫号过号）', () => {
  it('只看可见时钟；暂停期间冻结，恢复只补报当前状态', () => {
    const h = harness(at(10, 0));
    track(h.scope);
    h.state.visible = 1000;
    const fired: number[] = [];
    watchVisibleDeadline(h.registry, 'ticket:k1:miss', () => 30_000, (ctx) => fired.push(ctx.visibleNowMs ?? -1));

    h.registry.tick();
    expect(fired).toEqual([]);

    h.state.visible = 29_999;
    h.registry.tick();
    expect(fired).toEqual([]);

    // 暂停时可见时钟走不动（这里故意推大也一律冻结）
    h.state.paused = true;
    h.state.visible = 999_999;
    h.registry.tick();
    expect(fired).toEqual([]);

    h.state.paused = false;
    h.registry.tick();
    expect(fired).toEqual([999_999]);

    // 墙钟走多久都不影响可见截止
    h.state.wall = at(10, 30);
    h.registry.tick();
    expect(fired).toEqual([999_999]);
  });

  it('注册表没有可见时钟：读数抛错交给 onError，不触发回调也不冒泡', () => {
    const scope = track(new SceneScope());
    const errors: Array<{ id: string; error: unknown }> = [];
    const registry = createServiceTimedEvents(
      scope,
      { nowWallMs: () => at(10, 0) },
      { onError: (error, id) => errors.push({ error, id }) },
    );
    const fired: number[] = [];
    watchVisibleDeadline(registry, 'ticket:k2:miss', () => 1000, () => fired.push(1));
    expect(fired).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.id).toBe('ticket:k2:miss');
    expect(String(errors[0]!.error)).toMatch(/visible clock/);

    expect(() => registry.tick()).not.toThrow();
    expect(errors).toHaveLength(2); // 下一轮再报错，但不触发监听者
    expect(fired).toEqual([]);
  });
});

describe('暂停 / 隐藏：不补发错过的中间状态', () => {
  it('暂停期间 tick 完全不读；恢复后只报当前状态一次', () => {
    const h = harness(at(9, 30)); // 银行营业中
    track(h.scope);
    const log: boolean[] = [];
    watchVenueOpen(h.registry, 'bank', (open) => log.push(open));
    h.registry.tick(); // 基线 open
    expect(log).toEqual([]);

    h.state.paused = true;
    h.state.wall = at(20, 0);
    for (let i = 0; i < 5; i += 1) h.registry.tick();
    expect(log).toEqual([]);

    h.state.paused = false;
    h.registry.tick(); // 只报当前 closed 一次
    expect(log).toEqual([false]);

    h.registry.tick();
    h.state.wall = at(20, 1);
    h.registry.tick();
    expect(log).toEqual([false]);
  });
});

describe('稳定 id：重复登记替换、旧注销不误删', () => {
  it('同 id 再登记换掉监听者并沿用基线；旧注销函数不能删新登记', () => {
    const h = harness(at(9, 30));
    track(h.scope);
    const first: boolean[] = [];
    const second: boolean[] = [];
    const offFirst = watchVenueOpen(h.registry, 'bank', (open) => first.push(open));
    h.registry.tick(); // 基线 open=true

    const offSecond = watchVenueOpen(h.registry, 'bank', (open) => second.push(open));
    expect(h.registry.size).toBe(1);

    h.state.wall = at(19, 1);
    h.registry.tick();
    expect(first).toEqual([]);
    expect(second).toEqual([false]);

    offFirst(); // 已被替换：不能把新登记删掉
    expect(h.registry.has('venue:bank:open')).toBe(true);

    offSecond();
    expect(h.registry.has('venue:bank:open')).toBe(false);
  });

  it('unregister 对不存在的 id 返回 false，并清掉基线（重新登记从新基线开始）', () => {
    const h = harness(at(8, 55));
    track(h.scope);
    expect(h.registry.unregister('never-registered')).toBe(false);

    const log: boolean[] = [];
    watchMinuteWindow(h.registry, 'venue:bank:shift:cashier', { from: 540, to: 600 }, (inside) => log.push(inside));
    h.registry.tick(); // 基线 false
    expect(h.registry.unregister('venue:bank:shift:cashier')).toBe(true);

    watchMinuteWindow(h.registry, 'venue:bank:shift:cashier', { from: 540, to: 600 }, (inside) => log.push(inside));
    h.state.wall = at(9, 5);
    h.registry.tick(); // 新登记先建基线（true），不把旧基线的 false→true 当变化报
    expect(log).toEqual([]);
  });
});

describe('错误隔离与 scope 销毁', () => {
  it('一个监听者抛错不影响其它监听者，状态照常推进不在下一帧重复报错', () => {
    const h = harness(at(8, 50));
    track(h.scope);
    const seen: boolean[] = [];
    watchMinuteWindow(h.registry, 'w1', { from: 540, to: 600 }, () => {
      throw new Error('boom');
    });
    watchMinuteWindow(h.registry, 'w2', { from: 540, to: 600 }, (inside) => seen.push(inside));

    h.registry.tick(); // 两条都建基线 false
    expect(seen).toEqual([]);
    expect(h.errors).toEqual([]);

    h.state.wall = at(9, 1);
    h.registry.tick(); // w1 抛错被隔离，w2 照常收到
    expect(seen).toEqual([true]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]!.id).toBe('w1');
    expect(String(h.errors[0]!.error)).toMatch(/boom/);

    h.registry.tick();
    expect(h.errors).toHaveLength(1);
    expect(seen).toEqual([true]);
  });

  it('读数抛错：基线不动，读数恢复后正常报变化', () => {
    const h = harness(at(8, 50));
    track(h.scope);
    let broken = false;
    const log: boolean[] = [];
    h.registry.register<boolean>({
      id: 'flaky',
      read: (ctx) => {
        if (broken) throw new Error('read failed');
        return ctx.minuteOfDay >= 540;
      },
      onChange: (next) => log.push(next),
    });

    h.registry.tick(); // 基线 false
    broken = true;
    h.state.wall = at(9, 1);
    h.registry.tick(); // 读错：基线保留 false，报错
    expect(log).toEqual([]);
    expect(h.errors.map((e) => e.id)).toEqual(['flaky']);

    broken = false;
    h.registry.tick(); // 读数恢复，false→true 正常触发
    expect(log).toEqual([true]);
  });

  it('scope 销毁自动 dispose：登记清空，之后的 tick 无事发生，再登记被拒', () => {
    const h = harness(at(9, 30));
    const log: boolean[] = [];
    watchVenueOpen(h.registry, 'bank', (open) => log.push(open));
    h.registry.tick();
    expect(h.registry.size).toBe(1);

    h.scope.dispose();
    expect(h.registry.disposed).toBe(true);
    expect(h.registry.size).toBe(0);

    h.state.wall = at(19, 1);
    expect(() => h.registry.tick()).not.toThrow();
    expect(log).toEqual([]);

    expect(() => watchVenueOpen(h.registry, 'bank', () => undefined)).toThrow(/disposed/);
  });
});

describe('零轮询', () => {
  it('注册表自己不排任何定时器：时间流逝不会触发，只有 tick 才评估', () => {
    vi.useFakeTimers();
    const h = harness(at(8, 55));
    track(h.scope);
    const log: boolean[] = [];
    watchVenueOpen(h.registry, 'bank', (open) => log.push(open));

    h.registry.tick(); // 08:55 基线：未开门
    h.state.wall = at(9, 0);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(log).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    h.registry.tick();
    expect(log).toEqual([true]);
  });
});
