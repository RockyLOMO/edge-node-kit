/**
 * 零依赖场景生命周期作用域（借鉴自原 SceneScope 思路）。
 *
 * 场景与活动在一次挂载期间注册的全部资源——rAF 循环、定时器、DOM 监听、Store 订阅、
 * 观察器与异步回调护卫——统一收口在这里。卸载时按后进先出顺序一次清理，
 * 杜绝切场景后的内存泄漏、残留动画与串音。
 */

import { hasOpenModal } from './feedback';
import { ORIENTATION_PAUSE_EVENT } from './platform/orientationGuard';

export type Disposer = () => void;

/** 竖屏遮罩是否盖着：所有场景循环共用这一份状态，不必各自监听（43 号 H23：单一暂停器） */
let orientationPaused = false;
let watchingOrientation = false;
function watchOrientationPause(): void {
  if (watchingOrientation || typeof window === 'undefined') return;
  watchingOrientation = true;
  window.addEventListener(ORIENTATION_PAUSE_EVENT, (ev: Event) => {
    orientationPaused = Boolean((ev as CustomEvent<{ paused?: boolean }>).detail?.paused);
  });
}

export type FrameBoundary = 'initial' | 'hidden' | 'overlay' | 'resume' | 'invalid';

export interface FrameTimingInfo {
  /** 连续有效 rAF 时间戳差（毫秒，不钳制）；首帧/恢复/异常为 null */
  readonly rawIntervalMs: number | null;
  /** 钳制后的模拟步长（毫秒） */
  readonly simulationDtMs: number;
  /** 当前 rAF 时间戳（毫秒） */
  readonly frameTimestamp: number;
  /** 边界标记：非 null 时该帧不计入 FPS 正常样本 */
  readonly boundary: FrameBoundary | null;
}

export interface ManagedRaf {
  pause(): void;
  resume(): void;
  stop(): void;
  readonly running: boolean;
}

export class SceneScope {
  private static alive = 0;
  private readonly disposers = new Set<Disposer>();
  private disposed = false;

  constructor() {
    SceneScope.alive += 1;
  }

  /** 当前活跃的作用域数量（供单测与泄漏检测使用） */
  static get aliveCount(): number {
    return SceneScope.alive;
  }

  get active(): boolean {
    return !this.disposed;
  }

  get size(): number {
    return this.disposers.size;
  }

  /** 登记一个清理函数；返回可提前撤销该登记的函数。若作用域已销毁则立即执行。 */
  own(disposer: Disposer): Disposer {
    if (this.disposed) {
      disposer();
      return () => undefined;
    }
    let done = false;
    const wrapped: Disposer = () => {
      if (done) return;
      done = true;
      this.disposers.delete(wrapped);
      disposer();
    };
    this.disposers.add(wrapped);
    return wrapped;
  }

  /** 包装异步/延时回调：作用域已结束时自动忽略。 */
  guard<Args extends unknown[], R>(fn: (...args: Args) => R): (...args: Args) => R | undefined {
    return (...args: Args): R | undefined => (this.disposed ? undefined : fn(...args));
  }

  /** 托管任意 EventTarget（window / document / DOM / MediaQueryList 等）事件监听。 */
  listen<K extends keyof WindowEventMap>(
    target: Window,
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    options?: AddEventListenerOptions | boolean,
  ): Disposer;
  listen<K extends keyof DocumentEventMap>(
    target: Document,
    type: K,
    listener: (ev: DocumentEventMap[K]) => void,
    options?: AddEventListenerOptions | boolean,
  ): Disposer;
  listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (ev: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions | boolean,
  ): Disposer;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ): Disposer;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | ((ev: never) => void),
    options?: AddEventListenerOptions | boolean,
  ): Disposer {
    if (this.disposed) return () => undefined;
    const handler = listener as EventListenerOrEventListenerObject;
    target.addEventListener(type, handler, options);
    return this.own(() => target.removeEventListener(type, handler, options));
  }

  /** 托管一次性 setTimeout，销毁时自动取消。 */
  after(ms: number, fn: () => void): Disposer {
    if (this.disposed) return () => undefined;
    let id: number | null = null;
    const cancel = this.own(() => {
      if (id !== null) {
        globalThis.clearTimeout(id);
        id = null;
      }
    });
    id = globalThis.setTimeout(() => {
      id = null;
      cancel();
      if (!this.disposed) fn();
    }, ms) as unknown as number;
    return cancel;
  }

  /** 托管周期性 setInterval，销毁时自动取消。 */
  every(ms: number, fn: () => void): Disposer {
    if (this.disposed) return () => undefined;
    let id: number | null = globalThis.setInterval(() => {
      if (!this.disposed) fn();
    }, ms) as unknown as number;
    return this.own(() => {
      if (id !== null) {
        globalThis.clearInterval(id);
        id = null;
      }
    });
  }

  /** 托管 Store / 事件源订阅（传入 subscribe 函数，自动取消）。 */
  sub(subscribe: (fn: () => void) => Disposer, fn: () => void): Disposer {
    if (this.disposed) return () => undefined;
    const off = subscribe(this.guard(fn));
    return this.own(off);
  }

  /**
   * 托管 60fps requestAnimationFrame 循环：
   * - dtMs 上限钳制在 100ms，切后台回来不会瞬移穿模；
   * - 支持外部暂停/恢复（例如竖屏遮罩或弹窗期间）；
   * - pauseWhenOverlay：有顶层弹窗或竖屏遮罩盖着时这一帧不推进（盖住时不必高频渲染），
   *   盖子拿走自动恢复；只影响渲染与表演循环，现实日程、权威事务和定时器都不受影响。
   */
  raf(
    tick: (dtMs: number, now: number, timing?: FrameTimingInfo) => void,
    opts: { maxDtMs?: number; pauseWhenHidden?: boolean; pauseWhenOverlay?: boolean } = {},
  ): ManagedRaf {
    const maxDt = opts.maxDtMs ?? 100;
    const pauseWhenHidden = opts.pauseWhenHidden ?? true;
    const pauseWhenOverlay = opts.pauseWhenOverlay ?? false;
    if (pauseWhenOverlay) watchOrientationPause();
    let handle = 0;
    let last = 0;
    let paused = false;
    let pendingBoundary: FrameBoundary | null = 'initial';
    let stopped = this.disposed;

    const frame = (now: number) => {
      handle = 0;
      if (stopped || this.disposed || paused) return;
      const hiddenNow = pauseWhenHidden && typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const overlayNow = pauseWhenOverlay && (orientationPaused || hasOpenModal());
      if (hiddenNow || overlayNow) {
        pendingBoundary = hiddenNow ? 'hidden' : 'overlay';
        last = now;
        handle = requestAnimationFrame(frame);
        return;
      }
      const validNow = Number.isFinite(now);
      let rawIntervalMs: number | null = null;
      let boundary: FrameBoundary | null = pendingBoundary;
      let dt = 16.67;
      if (!validNow) {
        boundary = 'invalid';
        pendingBoundary = 'resume';
        last = 0;
      } else if (last <= 0) {
        boundary = boundary ?? 'initial';
        pendingBoundary = null;
        last = now;
      } else {
        const delta = now - last;
        if (!Number.isFinite(delta) || delta < 0) {
          boundary = 'invalid';
          pendingBoundary = null;
          last = now;
        } else {
          rawIntervalMs = delta;
          dt = Math.min(maxDt, delta);
          pendingBoundary = null;
          last = now;
        }
      }
      const timing: FrameTimingInfo = {
        rawIntervalMs,
        simulationDtMs: dt,
        frameTimestamp: validNow ? now : 0,
        boundary,
      };
      tick(dt, now, timing);
      if (!stopped && !this.disposed && !paused) {
        handle = requestAnimationFrame(frame);
      }
    };

    const startLoop = () => {
      if (stopped || this.disposed || paused || handle) return;
      last = 0;
      pendingBoundary = pendingBoundary ?? 'resume';
      handle = requestAnimationFrame(frame);
    };

    const stop = this.own(() => {
      stopped = true;
      if (handle) {
        cancelAnimationFrame(handle);
        handle = 0;
      }
    });

    if (!stopped && typeof requestAnimationFrame === 'function') {
      startLoop();
    }

    return {
      pause() {
        paused = true;
        if (handle) {
          cancelAnimationFrame(handle);
          handle = 0;
        }
      },
      resume() {
        if (stopped || !paused) return;
        paused = false;
        if (typeof requestAnimationFrame === 'function') startLoop();
      },
      stop,
      get running() {
        return !stopped && !paused;
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    SceneScope.alive = Math.max(0, SceneScope.alive - 1);
    const pending = [...this.disposers].reverse();
    this.disposers.clear();
    for (const fn of pending) fn();
  }
}
