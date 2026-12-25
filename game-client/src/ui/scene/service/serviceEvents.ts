import { worldClock } from '../../../core/scene/clock/worldClock';
/**
 * 59 号方案（§6.2 时间事件 / ED-EVENTS）：SceneScope 上的业务定时事件注册表。
 *
 * 干什么：把「营业开 / 闭、班次开始 / 结束、叫号 / 过号截止、任务过期、NPC 可用窗口」这类业务定时条件
 * 登记成一个稳定 id 的事件，只在读数真实变化的那一刻触发一次——替代场景里手写的轮询：
 *
 * ```ts
 * // 旧写法（每帧轮询 + 自己记上次的时刻）：
 * // if (nowMs - clockAt > 1000) { clockAt = nowMs; applyOpenState(); }
 * // 新写法（注册一次，开门 / 打烊各触发一次）：
 * const off = watchVenueOpen(events, 'bus_company', (open) => applyOpenState(open), { fireImmediately: true });
 * ```
 *
 * 硬约束（§6.2「只监听实际状态变化；生产不持续全世界高频扫描；场景计时由 Scope 清理」）：
 * - 注册表自己不创建任何定时器 / rAF / setInterval（零轮询）：每个 scope 只有一个时间事件评估入口 tick()，
 *   由现有场景循环驱动（宿主 SceneServiceHost.tick 之后调用，时钟已由宿主推进；本注册表不自带第二份时钟，
 *   墙钟 / 可见时钟都经构造时的函数读现有实例——SceneServiceHost 的 serverClock / visibleClock、或 worldClock）；
 * - 只在真实变化时触发：每次 tick 重新读一次当前状态与上次比较，相等什么都不发生；
 *   第一次评估只建立基线不触发（登记时给 fireImmediately: true 才会立刻播报一次当前状态）；
 * - 同一个稳定 id 重复登记 = 替换（沿用已评估的基线，不会把同一状态再报一遍，也不会出现两个监听者）；
 * - 隐藏 / 暂停遵循 VisibleScopeClock 语义：paused() 期间 tick() 完全冻结（不重读、不触发）；
 *   恢复后的第一次 tick 只补报「当前状态」这一次变化，不按错过的分钟逐个补发（没有事件堆积）；
 * - 单个监听者抛错不影响其它监听者（错误交给 onError，状态照常推进，不会在下一帧反复重放同一个错）；
 * - scope 销毁（切图 / 卸载）自动 dispose：登记全部清掉，不留任何监听者与计时器。
 *
 * 事件种类与稳定 id 约定（场景按这个起名，重连 / 切图后同一个条件还是同一个 id）：
 * - 营业开 / 闭：watchVenueOpen → `venue:<venueId>:open`；
 * - 班次 / 在岗 / NPC 可用窗口：watchMinuteWindow → 调用方给 id，建议 `venue:<venueId>:shift:<roleId>`、`npc:<npcId>:duty`；
 * - 任务过期 / 结算截止（服务端墙钟）：watchWallDeadline → 建议 `task:<taskId>:expiry`；
 * - 叫号 / 过号 / 离场缓冲（可见时钟，页面隐藏即冻结）：watchVisibleDeadline → 建议 `ticket:<ticketId>:miss`。
 * 结算完成、顾客离场这类「动作事件」不是时间读数，走 SceneServiceHost 的 on()，不在这里。
 */
import { isHoursOpenAt, venueMinuteOfDay, type ShopId } from '../../../../../shared/clock/worldSchedule';
import type { Disposer, SceneScope } from '../../scope';
import type { VisibleScopeClock } from '../../../core/service/serviceClocks';

/** 一次评估时的时间读数（全部由现有时钟投影，注册表不自带时钟） */
export interface ServiceTimedEventContext {
  /** 服务端墙钟（营业、班次截止、任务过期的权威读数） */
  readonly wallNowMs: number;
  /** 可见累计时钟（页面隐藏即冻结的交互计时）；这个注册表没有可见时钟时为 null */
  readonly visibleNowMs: number | null;
  /** 小镇当地当日分钟数 [0, 1440)，由 wallNowMs 经 shared/worldSchedule 投影（ Asia/Shanghai，不手写 +8） */
  readonly minuteOfDay: number;
}

/** 注册表读时间的三个入口：都指向调用方已有的时钟 / 暂停状态，不新建 */
export interface TimedEventClocks {
  /** 服务端墙钟（例如 () => host.serverClock.nowMs() 或 () => worldClock.now()） */
  readonly nowWallMs: () => number;
  readonly nowWorldMs?: () => number;
  /** 可见累计时钟（例如 () => host.visibleClock.elapsedMs()）；省略 = 这个注册表没有可见时钟 */
  readonly nowVisibleMs?: () => number;
  /** 页面隐藏 / 场景暂停（例如 () => !host.visibleClock.isVisible()）；省略 = 永不暂停 */
  readonly paused?: () => boolean;
}

/** 一条定时事件登记：读数是纯函数，变化才触发 */
export interface TimedEventWatch<S> {
  /** 稳定 id：同一个条件在任何时刻、重连后、切图回来都是同一个 id */
  readonly id: string;
  /** 读当前状态（每个 tick 调一次，必须便宜且无副作用） */
  readonly read: (ctx: ServiceTimedEventContext) => S;
  /** 状态相等判定；默认 Object.is（复合状态请给 equals 或返回稳定引用） */
  readonly equals?: (a: S, b: S) => boolean;
  /** 状态真实变化时调用一次；prev 在第一次评估（fireImmediately）时可能是 undefined */
  readonly onChange: (next: S, prev: S | undefined, ctx: ServiceTimedEventContext) => void;
  /** 登记时立刻评估一次并按变化规则播报（默认 false：第一次评估只建基线，不播报） */
  readonly fireImmediately?: boolean;
}

export interface ServiceTimedEventRegistry {
  /** 登记一条定时事件；同 id 替换（沿用基线，不重复播报）。返回注销函数 */
  register<S>(watch: TimedEventWatch<S>): Disposer;
  /** 按 id 注销；没有这条登记返回 false */
  unregister(id: string): boolean;
  has(id: string): boolean;
  /** 当前登记条数 */
  readonly size: number;
  /**
   * 唯一评估入口，由现有场景循环驱动（宿主 tick 之后调一次；暂停 / 隐藏时什么都不做）。
   * 重新读每条登记的状态，只在真实变化时触发。
   */
  tick(): void;
  dispose(): void;
  readonly disposed: boolean;
}

export interface ServiceTimedEventOptions {
  /** 监听者或读数抛错时的出口；省略 = 吞掉（与 DomainEventBus 同一约定：一个错监听者不影响其它） */
  readonly onError?: (error: unknown, watchId: string) => void;
}

interface HeldWatch {
  readonly read: TimedEventWatch<unknown>['read'];
  readonly equals: (a: unknown, b: unknown) => boolean;
  readonly onChange: TimedEventWatch<unknown>['onChange'];
}

const UNSET: unique symbol = Symbol('serviceEvents.unset');

class ServiceTimedEventRegistryImpl implements ServiceTimedEventRegistry {
  private readonly watches = new Map<string, HeldWatch>();
  private readonly states = new Map<string, unknown>();
  private disposedFlag = false;
  private readonly detachScope: Disposer;

  constructor(
    scope: SceneScope,
    private readonly clocks: TimedEventClocks,
    private readonly onError?: (error: unknown, watchId: string) => void,
  ) {
    // scope 销毁（切图 / 卸载）自动 dispose：登记全清，一个监听者也不留
    this.detachScope = scope.own(() => this.dispose());
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get size(): number {
    return this.watches.size;
  }

  register<S>(watch: TimedEventWatch<S>): Disposer {
    if (this.disposedFlag) throw new Error('ServiceTimedEventRegistry is already disposed');
    // 同一个稳定 id 重复登记 = 替换：沿用已评估的基线，不会把同一状态再报一遍
    const entry: HeldWatch = {
      read: watch.read as TimedEventWatch<unknown>['read'],
      equals: (watch.equals ?? Object.is) as (a: unknown, b: unknown) => boolean,
      onChange: watch.onChange as TimedEventWatch<unknown>['onChange'],
    };
    this.watches.set(watch.id, entry);
    // 与 tick 同一条前置条件：墙钟读不到有限数时整轮跳过（提示 / 隐藏时钟还没校准），不拿 NaN 去投影当地时间
    if (watch.fireImmediately && Number.isFinite(this.clocks.nowWallMs())) {
      this.evaluate(watch.id, this.buildCtx(), true);
    }
    return () => {
      // 只注销「还是这条登记」的情况：被同 id 新登记替换后，旧注销函数不能误删新的
      if (this.watches.get(watch.id) === entry) {
        this.watches.delete(watch.id);
        this.states.delete(watch.id);
      }
    };
  }

  unregister(id: string): boolean {
    this.states.delete(id);
    return this.watches.delete(id);
  }

  has(id: string): boolean {
    return this.watches.has(id);
  }

  tick(): void {
    if (this.disposedFlag) return;
    if (this.clocks.paused?.() === true) return; // 隐藏 / 暂停：完全冻结，不重读不触发
    const wallNowMs = this.clocks.nowWallMs();
    if (!Number.isFinite(wallNowMs)) return;
    const ctx = this.buildCtx();
    for (const id of [...this.watches.keys()]) this.evaluate(id, ctx, false);
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.watches.clear();
    this.states.clear();
    this.detachScope();
  }

  private buildCtx(): ServiceTimedEventContext {
    const wallNowMs = this.clocks.nowWallMs();
    return {
      wallNowMs,
      visibleNowMs: this.clocks.nowVisibleMs?.() ?? null,
      minuteOfDay: venueMinuteOfDay(this.clocks.nowWorldMs?.() ?? wallNowMs),
    };
  }

  /**
   * 评估一条登记：读数变化才触发；第一次评估只建基线不播报（fireOnFirst = 登记的 fireImmediately 除外——
   * 那是显式要求的「现在就把当前状态告诉我」，prev 为 undefined）。
   * 读数 / 监听者抛错都隔离：读数错了基线不动下一个 tick 再试；监听者错了状态照常推进，不在下一帧重放同一个错。
   */
  private evaluate(id: string, ctx: ServiceTimedEventContext, fireOnFirst: boolean): void {
    const held = this.watches.get(id);
    if (!held) return;
    let next: unknown;
    try {
      next = held.read(ctx);
    } catch (error) {
      this.onError?.(error, id);
      return;
    }
    const prev = this.states.get(id) ?? UNSET;
    if (prev !== UNSET && held.equals(prev, next)) return;
    this.states.set(id, next);
    if (prev === UNSET && !fireOnFirst) return;
    try {
      held.onChange(next, prev === UNSET ? undefined : prev, ctx);
    } catch (error) {
      this.onError?.(error, id);
    }
  }
}

/**
 * 在 SceneScope 上建一个业务定时事件注册表。一个 scope 一个：它是这个 scope 唯一的时间事件评估入口，
 * 由现有场景循环 tick 驱动；scope 销毁时自动清空。
 */
export function createServiceTimedEvents(scope: SceneScope, clocks: TimedEventClocks, opts?: ServiceTimedEventOptions): ServiceTimedEventRegistry {
  return new ServiceTimedEventRegistryImpl(scope, clocks, opts?.onError);
}

/**
 * 场景可选作用域版本：场景还没挂到 scope 上、或此刻给不出时钟（例如切图 / 卸载途中）时返回 null，
 * 调用方照常往下走、跳过登记即可；下面四个 watch* 登记函数都接受 null（空操作，返回空注销函数）。
 * 作用域已销毁也返回 null——已销毁的 scope 上建出来的注册表每个 tick 都不做事、register 还会抛错，
 * 不如让调用方拿到 null 后走「没有定时事件」的分支。
 */
export function createSceneTimedEventsOrNull(
  scope: SceneScope | null | undefined,
  clocks: TimedEventClocks | null | undefined,
  opts?: ServiceTimedEventOptions,
): ServiceTimedEventRegistry | null {
  if (!scope || !clocks || !scope.active) return null;
  return createServiceTimedEvents(scope, clocks, opts);
}

// ───────────────────── 常用业务定时事件（§6.2 列举的种类；id 按上面的约定起名） ─────────────────────

/**
 * 营业开 / 闭（`venue:<venueId>:open`）：开门那一刻、打烊那一刻各触发一次。
 * 营业表读 shared/worldSchedule 的 VENUE_HOURS——时刻的唯一来源，这里不抄。
 */
export function watchVenueOpen(
  registry: ServiceTimedEventRegistry | null | undefined,
  venueId: ShopId,
  onChange: (open: boolean, ctx: ServiceTimedEventContext) => void,
  opts?: { readonly fireImmediately?: boolean },
): Disposer {
  if (!registry) return () => undefined;
  return registry.register<boolean>({
    id: `venue:${venueId}:open`,
    read: (ctx) => isHoursOpenAt(worldClock.settings.hours[venueId], ctx.minuteOfDay),
    onChange: (open, _prev, ctx) => onChange(open as boolean, ctx),
    ...(opts?.fireImmediately !== undefined ? { fireImmediately: opts.fireImmediately } : {}),
  });
}

/**
 * 当日分钟窗口（班次开始 / 结束、NPC 在岗与可用窗口）：[from, to) 内为 true，进出窗口各触发一次。
 * 窗口与营业表同一条规则——不跨午夜（0 <= from < to <= 1440）；调用方从 CORE_VENUE_HOURS / 日程数据取窗口，这里不抄。
 */
export function watchMinuteWindow(
  registry: ServiceTimedEventRegistry | null | undefined,
  id: string,
  window: { readonly from: number; readonly to: number },
  onChange: (inside: boolean, ctx: ServiceTimedEventContext) => void,
  opts?: { readonly fireImmediately?: boolean },
): Disposer {
  if (!Number.isFinite(window.from) || !Number.isFinite(window.to) || window.from < 0 || window.from >= window.to || window.to > 1440) {
    throw new Error(`watchMinuteWindow "${id}": window must be 0 <= from < to <= 1440 (got ${window.from}..${window.to})`);
  }
  if (!registry) return () => undefined;
  return registry.register<boolean>({
    id,
    read: (ctx) => ctx.minuteOfDay >= window.from && ctx.minuteOfDay < window.to,
    onChange: (inside, _prev, ctx) => onChange(inside as boolean, ctx),
    ...(opts?.fireImmediately !== undefined ? { fireImmediately: opts.fireImmediately } : {}),
  });
}

/**
 * 服务端墙钟的截止时刻（任务过期、结算截止）：到了那一刻触发一次（只报「到点」这个上升沿）。
 * 闹钟语义：登记时截止已经过了就立刻报一次（内部 fireImmediately）；读不到截止时刻（返回 null / undefined）= 还没安排，不触发；
 * 同一 id 要重新约定一个新截止，先注销旧登记再登记（同 id 的基线会沿用——这是「重复登记不重复播报」的代价）。
 */
export function watchWallDeadline(
  registry: ServiceTimedEventRegistry | null | undefined,
  id: string,
  readDeadline: () => number | null | undefined,
  onChange: (ctx: ServiceTimedEventContext) => void,
): Disposer {
  if (!registry) return () => undefined;
  return registry.register<boolean>({
    id,
    read: (ctx) => {
      const deadline = readDeadline();
      return deadline !== null && deadline !== undefined && Number.isFinite(deadline) && ctx.wallNowMs >= deadline;
    },
    onChange: (reached, _prev, ctx) => {
      if (reached) onChange(ctx);
    },
    fireImmediately: true,
  });
}

/**
 * 可见时钟的截止时刻（叫号后的过号、离场缓冲这类儿童友好交互计时）：页面隐藏 / 暂停时冻结，恢复不补发。
 * 闹钟语义同 watchWallDeadline（登记时已经过了就立刻报）；注册表没有可见时钟（构造时没给 nowVisibleMs）时
 * 读数抛错（走 onError）——可见截止读不到时间就是写错了。
 */
export function watchVisibleDeadline(
  registry: ServiceTimedEventRegistry | null | undefined,
  id: string,
  readDeadline: () => number | null | undefined,
  onChange: (ctx: ServiceTimedEventContext) => void,
): Disposer {
  if (!registry) return () => undefined;
  return registry.register<boolean>({
    id,
    read: (ctx) => {
      if (ctx.visibleNowMs === null) throw new Error(`watchVisibleDeadline "${id}" needs a visible clock (nowVisibleMs)`);
      const deadline = readDeadline();
      return deadline !== null && deadline !== undefined && Number.isFinite(deadline) && ctx.visibleNowMs >= deadline;
    },
    onChange: (reached, _prev, ctx) => {
      if (reached) onChange(ctx);
    },
    fireImmediately: true,
  });
}

export interface VisibleTimedStateHandle {
  readonly token: symbol;
  cancel(): boolean;
}

/**
 * A single scene-local state that expires on an existing visible clock.
 * Replacing a state retires its old timer and token without firing rollback.
 * Cancelling or expiring the current state publishes one clear notification.
 */
export function createVisibleTimedState<T>(
  scope: SceneScope,
  clock: Pick<VisibleScopeClock, 'scheduleAfter'>,
  onCleared?: (previous: T) => void,
) {
  let active: { readonly token: symbol; readonly value: T; cancelTimer?: () => void } | undefined;

  function clear(token: symbol | undefined, notify: boolean): boolean {
    const state = active;
    if (!state || token !== state.token) return false;
    active = undefined;
    state.cancelTimer?.();
    if (notify && scope.active) onCleared?.(state.value);
    return true;
  }

  scope.own(() => { clear(active?.token, false); });
  return {
    get value(): T | undefined { return active?.value; },

    activate(value: T, durationMs: number): VisibleTimedStateHandle | null {
      if (!scope.active || !Number.isFinite(durationMs) || durationMs < 0) return null;
      clear(active?.token, false);
      const token = Symbol('visible-timed-state');
      active = { token, value };
      const timer = clock.scheduleAfter(durationMs, () => clear(token, true));
      if (active?.token === token) active.cancelTimer = timer.cancel;
      return { token, cancel: () => clear(token, true) };
    },

    cancel(): boolean {
      return clear(active?.token, true);
    },
  };
}
