import { motionOn } from '../feedback';
import type { SceneScope } from '../scope';

type Confetti = typeof import('canvas-confetti');
export interface CookingCelebration {
  readonly eventId?: string;
  readonly firstTime: boolean;
  readonly replayed: boolean;
}

const seen = new Set<string>();
const COLORS = ['#f8968f', '#91d9bc', '#ffe49a'];
let modulePromise: Promise<Confetti | null> | undefined;
/** 全局单活跃画布互斥槽：无论是通用 triggerCelebration 还是厨房 createKitchenCelebration，最多一组在播。 */
let activeCelebrationReset: (() => void) | null = null;

function claimSingleActiveCelebration(reset: () => void): void {
  if (activeCelebrationReset && activeCelebrationReset !== reset) {
    activeCelebrationReset();
  }
  activeCelebrationReset = reset;
}

function releaseActiveCelebration(reset: () => void): void {
  if (activeCelebrationReset === reset) activeCelebrationReset = null;
}

export function preloadKitchenCelebration(): Promise<Confetti | null> {
  return modulePromise ??= import('canvas-confetti').then(({ default: confetti }) => confetti, () => {
    modulePromise = undefined;
    return null;
  });
}

export interface CelebrationBurstOptions {
  /** 发射锚点（页面元素或视口坐标）；缺省在画面中上方 */
  readonly target?: Element | { readonly x: number; readonly y: number };
  /** 可选事件去重 ID（提供时同一 ID 只播一次） */
  readonly eventId?: string;
  /** 粒子数（合规上限 28，默认 24） */
  readonly count?: number;
}

let globalInstance: ReturnType<Confetti['create']> | undefined;
let globalCanvas: HTMLCanvasElement | undefined;
let globalResetTimer: number | undefined;
let globalTeardownWatchers: (() => void) | undefined;
let globalGeneration = 0;

/** 立即清空当前活跃撒花画布与定时器（由 shell.ts 场景卸载与降动效变化调用）。 */
export function resetCelebration(): void {
  globalGeneration += 1;
  if (globalResetTimer !== undefined) {
    window.clearTimeout(globalResetTimer);
    globalResetTimer = undefined;
  }
  globalTeardownWatchers?.();
  globalTeardownWatchers = undefined;
  globalInstance?.reset();
  globalInstance = undefined;
  globalCanvas?.remove();
  globalCanvas = undefined;
  releaseActiveCelebration(resetCelebration);
}

function watchGlobalReducedMotion(): () => void {
  const cleanups: Array<() => void> = [];
  const onStop = () => {
    if (!motionOn() || document.hidden) resetCelebration();
  };
  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  if (query && typeof query.addEventListener === 'function') {
    query.addEventListener('change', onStop);
    cleanups.push(() => query.removeEventListener('change', onStop));
  }
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(onStop);
    observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
    cleanups.push(() => observer.disconnect());
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onStop);
    cleanups.push(() => document.removeEventListener('visibilitychange', onStop));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

/**
 * 全游戏统一的合规撒花入口（canvas-confetti 单画布、降动效/隐藏页面自动停、1.2s 强制 reset、最多一组在播）。
 * 替代旧 feedback.ts 的 DOM emoji burst()/celebrate()。
 */
export function triggerCelebration(opts: CelebrationBurstOptions = {}): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (opts.eventId) {
    if (seen.has(opts.eventId)) return;
    seen.add(opts.eventId);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
  }
  if (!motionOn() || document.hidden) return;
  const host = document.getElementById('fx-layer') ?? document.body;
  if (!host) return;
  claimSingleActiveCelebration(resetCelebration);
  resetCelebration();
  claimSingleActiveCelebration(resetCelebration);
  const token = globalGeneration;
  const count = Math.max(8, Math.min(28, opts.count ?? 24));
  let originX = 0.5;
  let originY = 0.42;
  const w = Math.max(1, window.innerWidth || 1);
  const h = Math.max(1, window.innerHeight || 1);
  if (opts.target instanceof Element) {
    const r = opts.target.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      originX = Math.max(0.05, Math.min(0.95, (r.left + r.width / 2) / w));
      originY = Math.max(0.05, Math.min(0.95, (r.top + r.height / 2) / h));
    }
  } else if (opts.target) {
    originX = Math.max(0.05, Math.min(0.95, opts.target.x / w));
    originY = Math.max(0.05, Math.min(0.95, opts.target.y / h));
  }
  void preloadKitchenCelebration().then((confetti) => {
    if (!confetti || token !== globalGeneration || !motionOn() || document.hidden || !host.isConnected) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'k66-celebration';
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;';
    canvas.dataset.particles = String(count);
    canvas.setAttribute('aria-hidden', 'true');
    host.append(canvas);
    globalCanvas = canvas;
    globalInstance = confetti.create(canvas, { resize: true, useWorker: false, disableForReducedMotion: true });
    globalTeardownWatchers = watchGlobalReducedMotion();
    void globalInstance({
      particleCount: count,
      spread: 62,
      startVelocity: 22,
      ticks: 48,
      colors: COLORS,
      origin: { x: originX, y: originY },
    });
    globalResetTimer = window.setTimeout(resetCelebration, 1200);
  });
}

export function createKitchenCelebration(root: HTMLElement, scope: SceneScope) {
  let instance: ReturnType<Confetti['create']> | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let timeout: number | undefined;
  let generation = 0;

  const reset = () => {
    generation += 1;
    if (timeout !== undefined) { window.clearTimeout(timeout); timeout = undefined; }
    instance?.reset();
    instance = undefined;
    canvas?.remove();
    canvas = undefined;
    releaseActiveCelebration(reset);
  };
  scope.own(reset);
  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  if (query) scope.listen(query, 'change', () => { if (!motionOn()) reset(); });
  const observer = new MutationObserver(() => { if (!motionOn()) reset(); });
  observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
  scope.own(() => observer.disconnect());

  return {
    reset,
    async show(event: CookingCelebration, plate: Element): Promise<void> {
      const id = event.eventId;
      if (!id || !event.firstTime || event.replayed || seen.has(id) || !root.isConnected || !scope.active) return;
      seen.add(id);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      claimSingleActiveCelebration(reset);
      reset();
      claimSingleActiveCelebration(reset);
      if (!motionOn() || document.hidden) return;
      const token = generation;
      const confetti = await preloadKitchenCelebration();
      if (!confetti || token !== generation || !scope.active || !motionOn() || document.hidden || !root.isConnected) return;
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const dish = plate.getBoundingClientRect();
      const normalize = (value: number) => Math.max(0, Math.min(1, value));
      const y = normalize((dish.top + dish.height * .46 - bounds.top) / bounds.height);
      canvas = document.createElement('canvas');
      canvas.className = 'k66-celebration';
      canvas.dataset.particles = '28';
      canvas.setAttribute('aria-hidden', 'true');
      root.append(canvas);
      instance = confetti.create(canvas, { resize: true, useWorker: false, disableForReducedMotion: true });
      for (const edge of [0, 1]) {
        void instance({
          particleCount: 14, spread: 48, startVelocity: 20, ticks: 45, colors: COLORS,
          angle: edge === 0 ? 63 : 117,
          origin: { x: normalize((dish.left + dish.width * (edge ? .88 : .12) - bounds.left) / bounds.width), y },
        });
      }
      timeout = window.setTimeout(reset, 1200);
    },
  };
}
