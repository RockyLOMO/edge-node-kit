/**
 * 51 号概念宣传轮播组件（GameShowcase）。
 *
 * 严格约束：
 * - 单一索引与单一定时器（默认 6000ms），最多 2 个 <img> 图层做 600ms opacity 淡入；
 * - 绝不阻塞登录注册表单；首图异步加载，完成后按需空闲预取下一张，最多 2 个并发；
 * - 超时（3s）/ 404 / 解码失败 / 离线均不黑屏，保持现图或故事书底色 + 文案，最多 1 次重试；
 * - 无视频元素、无视频请求、无自动音频播放；52 号起移除「Concept Art · 概念画面（非实机）」角标，不阻止表单输入；
 * - 页面隐藏、reduced-motion、悬停/聚焦或用户手动暂停时停计时；切换登录/注册 tab 不重置状态。
 */
import { h, svgNode } from '../dom';
import type { ShowcaseItem } from './showcaseConfig';

export interface ShowcaseImageLoadResult {
  readonly ok: boolean;
  readonly reason?: 'error' | 'timeout' | 'aborted';
}

export type ShowcaseManualAction =
  | { readonly type: 'prev' | 'next' | 'pause' | 'resume' }
  | { readonly type: 'topic'; readonly item: ShowcaseItem };

export interface ShowcaseDeps {
  autoAdvanceMs?: number;
  transitionMs?: number;
  loadTimeoutMs?: number;
  setTimeout?: (fn: () => void, ms: number) => number;
  clearTimeout?: (id: number) => void;
  reducedMotion?: () => boolean;
  isHidden?: () => boolean;
  loadImage?: (url: string, signal: AbortSignal) => Promise<ShowcaseImageLoadResult>;
  onVisibilityChange?: (cb: () => void) => () => void;
  onOnline?: (cb: () => void) => () => void;
  /** 52 号 M1：仅在用户主动操作（点按钮/圆点/键盘/滑动）时触发，自动轮播不触发 */
  onManualAction?: (action: ShowcaseManualAction) => void;
}

export interface ShowcaseHandle {
  readonly node: HTMLElement;
  pause(): void;
  resume(): void;
  next(): void;
  prev(): void;
  goTo(index: number): void;
  readonly state: {
    readonly currentIndex: number;
    readonly userPaused: boolean;
    readonly hidden: boolean;
    readonly reducedMotion: boolean;
    readonly loadState: 'loading' | 'ready' | 'fallback';
    readonly disposed: boolean;
    readonly generation: number;
  };
  dispose(): void;
}

const PREV_ICON = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15 5 L8 12 L15 19" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const NEXT_ICON = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M9 5 L16 12 L9 19" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PAUSE_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.5" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1.5" fill="currentColor"/></svg>`;
const PLAY_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><polygon points="7,5 19,12 7,19" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

function defaultLoadImage(url: string, signal: AbortSignal, timeoutMs: number): Promise<ShowcaseImageLoadResult> {
  return new Promise<ShowcaseImageLoadResult>((resolve) => {
    if (signal.aborted) {
      resolve({ ok: false, reason: 'aborted' });
      return;
    }
    const img = new Image();
    img.decoding = 'async';
    let settled = false;
    const finish = (res: ShowcaseImageLoadResult): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
      resolve(res);
    };
    const onAbort = (): void => finish({ ok: false, reason: 'aborted' });
    const timer = window.setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    img.onload = () => {
      if (typeof img.decode === 'function') {
        void img.decode().then(
          () => finish({ ok: true }),
          () => finish({ ok: true }),
        );
      } else {
        finish({ ok: true });
      }
    };
    img.onerror = () => finish({ ok: false, reason: 'error' });
    img.src = url;
  });
}

export function createGameShowcase(items: readonly ShowcaseItem[], deps: ShowcaseDeps = {}): ShowcaseHandle {
  const autoAdvanceMs = deps.autoAdvanceMs ?? 6000;
  const loadTimeoutMs = deps.loadTimeoutMs ?? 3000;
  const setTimer = deps.setTimeout ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearTimer = deps.clearTimeout ?? ((id) => window.clearTimeout(id));
  const checkReducedMotion =
    deps.reducedMotion ??
    (() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const checkHidden = deps.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);

  let currentIndex = 0;
  let userPaused = false;
  let hoverPaused = false;
  let focusPaused = false;
  let hidden = checkHidden();
  const reducedMotion = checkReducedMotion();
  let loadState: 'loading' | 'ready' | 'fallback' = 'loading';
  let disposed = false;
  let generation = 0;
  let autoTimer: number | null = null;
  let activeLayer: 0 | 1 = 0;

  const statusByIndex = new Map<number, 'idle' | 'loading' | 'ready' | 'failed'>();
  const retriesUsed = new Map<number, number>();
  const inFlight = new Map<number, AbortController>();

  const loadImpl = deps.loadImage ?? ((url: string, signal: AbortSignal) => defaultLoadImage(url, signal, loadTimeoutMs));

  const layers: [HTMLImageElement, HTMLImageElement] = [
    h('img', { class: 'showcase-img is-active', alt: '', decoding: 'async' }) as HTMLImageElement,
    h('img', { class: 'showcase-img', alt: '', decoding: 'async' }) as HTMLImageElement,
  ];

  const fallbackCard = h(
    'div',
    { class: 'showcase-fallback', 'aria-hidden': 'true' },
    h('div', { class: 'showcase-fallback-badge' }, 'Starry Town'),
    h('p', { class: 'showcase-fallback-sub' }, items[0]?.zhTitle ?? '星语小镇'),
  );

  const stage = h(
    'div',
    { class: 'showcase-stage', 'data-load-state': 'loading' },
    fallbackCard,
    layers[0],
    layers[1],
  );

  const titleEn = h('span', { class: 'showcase-title-en' }, '');
  const titleZh = h('span', { class: 'showcase-title-zh' }, '');
  const descEn = h('p', { class: 'showcase-desc-en' }, '');
  const descZh = h('p', { class: 'showcase-desc-zh' }, '');
  const srStatus = h('span', { class: 'sr-only', 'aria-live': 'off' }, '');

  const dots: HTMLButtonElement[] = items.map((item, idx) =>
    h(
      'button',
      {
        type: 'button',
        class: `showcase-dot-btn${idx === 0 ? ' is-active' : ''}`,
        'aria-label': `切换到第 ${idx + 1} 张：${item.zhTitle}`,
        'aria-current': idx === 0 ? 'true' : undefined,
        onclick: () => {
          goTo(idx, true);
          const picked = items[idx];
          if (picked) deps.onManualAction?.({ type: 'topic', item: picked });
        },
      },
      h('span', { class: 'showcase-dot', 'aria-hidden': 'true' }),
    ) as HTMLButtonElement,
  );

  const prevBtn = h(
    'button',
    {
      type: 'button',
      class: 'showcase-nav-btn',
      'aria-label': '上一张画面',
      onclick: () => {
        prev();
        deps.onManualAction?.({ type: 'prev' });
      },
    },
    svgNode(PREV_ICON),
  ) as HTMLButtonElement;

  const pauseBtn = h(
    'button',
    {
      type: 'button',
      class: 'showcase-nav-btn showcase-pause-btn',
      'aria-label': '暂停轮播',
      'aria-pressed': 'false',
      onclick: () => {
        if (userPaused) {
          resume();
          deps.onManualAction?.({ type: 'resume' });
        } else {
          pause();
          deps.onManualAction?.({ type: 'pause' });
        }
      },
    },
    svgNode(PAUSE_ICON),
  ) as HTMLButtonElement;

  const nextBtn = h(
    'button',
    {
      type: 'button',
      class: 'showcase-nav-btn',
      'aria-label': '下一张画面',
      onclick: () => {
        next();
        deps.onManualAction?.({ type: 'next' });
      },
    },
    svgNode(NEXT_ICON),
  ) as HTMLButtonElement;

  const node = h(
    'section',
    {
      class: `game-showcase${reducedMotion ? ' is-reduced-motion' : ''}`,
      'data-showcase': 'true',
      'aria-label': '星语小镇风景画廊',
      tabindex: '0',
    },
    stage,
    h(
      'div',
      { class: 'showcase-caption-bar' },
      h(
        'div',
        { class: 'showcase-copy' },
        h('div', { class: 'showcase-titles' }, titleEn, h('span', { class: 'showcase-sep', 'aria-hidden': 'true' }, '·'), titleZh),
        descEn,
        descZh,
      ),
      h(
        'div',
        { class: 'showcase-controls' },
        h('div', { class: 'showcase-dots', role: 'group', 'aria-label': '画面分页' }, ...dots),
        h('div', { class: 'showcase-actions' }, prevBtn, pauseBtn, nextBtn),
      ),
      srStatus,
    ),
  );

  const clearAutoTimer = (): void => {
    if (autoTimer !== null) {
      clearTimer(autoTimer);
      autoTimer = null;
    }
  };

  const canAutoPlay = (): boolean => {
    if (disposed || !items.length || items.length < 2) return false;
    if (userPaused || hoverPaused || focusPaused || hidden || reducedMotion) return false;
    if (statusByIndex.get(currentIndex) !== 'ready') return false;
    return true;
  };

  const scheduleNext = (): void => {
    clearAutoTimer();
    if (!canAutoPlay()) return;
    const expectedGen = generation;
    autoTimer = setTimer(() => {
      autoTimer = null;
      if (disposed || expectedGen !== generation || !canAutoPlay()) return;
      advance(1, false);
    }, autoAdvanceMs);
  };

  const syncPauseButton = (): void => {
    pauseBtn.setAttribute('aria-pressed', userPaused ? 'true' : 'false');
    pauseBtn.setAttribute('aria-label', userPaused ? '继续轮播' : '暂停轮播');
    pauseBtn.replaceChildren(svgNode(userPaused ? PLAY_ICON : PAUSE_ICON));
  };

  const syncCaptionAndDots = (announceManual: boolean): void => {
    const item = items[currentIndex];
    if (!item) return;
    titleEn.textContent = item.enTitle;
    titleZh.textContent = item.zhTitle;
    descEn.textContent = item.enDescription;
    descZh.textContent = item.zhDescription;
    const fbSub = fallbackCard.querySelector('.showcase-fallback-sub');
    if (fbSub) fbSub.textContent = `${item.enTitle} · ${item.zhTitle}`;
    dots.forEach((dot, i) => {
      const active = i === currentIndex;
      dot.classList.toggle('is-active', active);
      if (active) dot.setAttribute('aria-current', 'true');
      else dot.removeAttribute('aria-current');
    });
    if (announceManual) {
      srStatus.setAttribute('aria-live', 'polite');
      srStatus.textContent = `第 ${currentIndex + 1} 张，共 ${items.length} 张：${item.zhTitle}`;
    } else {
      srStatus.setAttribute('aria-live', 'off');
    }
    node.dataset.currentIndex = String(currentIndex);
  };

  const showReadyLayerFor = (index: number): void => {
    const item = items[index];
    if (!item?.url) return;
    const targetLayer: 0 | 1 = layers[activeLayer].src === item.url ? activeLayer : activeLayer === 0 ? 1 : 0;
    const img = layers[targetLayer];
    const prevImg = layers[targetLayer === 0 ? 1 : 0];
    img.alt = `${item.altZh} (${item.altEn})`;
    if (img.getAttribute('src') !== item.url) img.src = item.url;
    img.classList.add('is-active');
    if (targetLayer !== activeLayer) prevImg.classList.remove('is-active');
    activeLayer = targetLayer;
    loadState = 'ready';
    stage.dataset.loadState = 'ready';
    fallbackCard.classList.add('is-hidden');
  };

  const requestSlide = (index: number, allowRetry: boolean): void => {
    if (disposed || index < 0 || index >= items.length) return;
    const item = items[index];
    const st = statusByIndex.get(index) ?? 'idle';
    if (!item.url) {
      statusByIndex.set(index, 'failed');
      if (index === currentIndex) {
        loadState = 'fallback';
        stage.dataset.loadState = 'fallback';
        fallbackCard.classList.remove('is-hidden');
      }
      return;
    }
    if (st === 'ready') {
      if (index === currentIndex) {
        showReadyLayerFor(index);
        scheduleNext();
        prefetchNeighbor(index);
      }
      return;
    }
    if (st === 'loading') return;
    if (st === 'failed') {
      const used = retriesUsed.get(index) ?? 0;
      if (!allowRetry || used >= 1) {
        if (index === currentIndex && !layers[activeLayer].getAttribute('src')) {
          loadState = 'fallback';
          stage.dataset.loadState = 'fallback';
          fallbackCard.classList.remove('is-hidden');
        }
        return;
      }
      retriesUsed.set(index, used + 1);
    }
    if (inFlight.size >= 2) {
      if (index !== currentIndex) return;
      for (const [k, existingAc] of inFlight) {
        if (k === index) continue;
        existingAc.abort();
        inFlight.delete(k);
        if (statusByIndex.get(k) === 'loading') statusByIndex.set(k, 'idle');
        if (inFlight.size < 2) break;
      }
      if (inFlight.size >= 2) return;
    }

    const ac = new AbortController();
    inFlight.set(index, ac);
    statusByIndex.set(index, 'loading');
    if (index === currentIndex && loadState !== 'ready') {
      loadState = 'loading';
      stage.dataset.loadState = 'loading';
    }
    const reqGen = generation;
    void loadImpl(item.url, ac.signal).then((res) => {
      if (inFlight.get(index) === ac) inFlight.delete(index);
      if (disposed || reqGen !== generation) return;
      if (res.ok) {
        statusByIndex.set(index, 'ready');
        if (index === currentIndex) {
          showReadyLayerFor(index);
          scheduleNext();
          prefetchNeighbor(index);
        }
      } else if (res.reason !== 'aborted') {
        statusByIndex.set(index, 'failed');
        if (index === currentIndex) {
          if (!layers[activeLayer].classList.contains('is-active') || !layers[activeLayer].getAttribute('src')) {
            loadState = 'fallback';
            stage.dataset.loadState = 'fallback';
            fallbackCard.classList.remove('is-hidden');
          }
          clearAutoTimer();
        }
      }
    });
  };

  const prefetchNeighbor = (index: number): void => {
    if (disposed || items.length < 2) return;
    const nextIdx = (index + 1) % items.length;
    const st = statusByIndex.get(nextIdx) ?? 'idle';
    if (st === 'idle' && inFlight.size < 2) {
      requestSlide(nextIdx, false);
    }
  };

  const goTo = (index: number, manual = true): void => {
    if (disposed || !items.length) return;
    const normalized = ((index % items.length) + items.length) % items.length;
    currentIndex = normalized;
    clearAutoTimer();
    syncCaptionAndDots(manual);
    requestSlide(normalized, manual);
  };

  const advance = (delta: number, manual: boolean): void => {
    goTo(currentIndex + delta, manual);
  };

  const pause = (): void => {
    userPaused = true;
    clearAutoTimer();
    syncPauseButton();
  };

  const resume = (): void => {
    userPaused = false;
    syncPauseButton();
    scheduleNext();
  };

  const next = (): void => advance(1, true);
  const prev = (): void => advance(-1, true);

  // 悬停 / 聚焦 / 键盘 / 滑动手势（仅限定在轮播区域，不拦截竖直滚动或表单）
  const onMouseEnter = (): void => {
    hoverPaused = true;
    clearAutoTimer();
  };
  const onMouseLeave = (): void => {
    hoverPaused = false;
    scheduleNext();
  };
  const onFocusIn = (): void => {
    focusPaused = true;
    clearAutoTimer();
  };
  const onFocusOut = (e: FocusEvent): void => {
    const related = e.relatedTarget as Node | null;
    if (related && node.contains(related)) return;
    focusPaused = false;
    scheduleNext();
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (typeof document !== 'undefined' && !node.contains(document.activeElement)) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      prev();
      deps.onManualAction?.({ type: 'prev' });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      next();
      deps.onManualAction?.({ type: 'next' });
    }
  };

  let swipeStart: { x: number; y: number } | null = null;
  const onPointerDown = (e: PointerEvent): void => {
    swipeStart = { x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e: PointerEvent): void => {
    if (!swipeStart) return;
    const dx = e.clientX - swipeStart.x;
    const dy = e.clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(dx) >= 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
      if (dx < 0) {
        next();
        deps.onManualAction?.({ type: 'next' });
      } else {
        prev();
        deps.onManualAction?.({ type: 'prev' });
      }
    }
  };
  const onPointerCancel = (): void => {
    swipeStart = null;
  };

  node.addEventListener('mouseenter', onMouseEnter);
  node.addEventListener('mouseleave', onMouseLeave);
  node.addEventListener('focusin', onFocusIn);
  node.addEventListener('focusout', onFocusOut);
  node.addEventListener('keydown', onKeyDown);
  stage.addEventListener('pointerdown', onPointerDown, { passive: true });
  stage.addEventListener('pointerup', onPointerUp, { passive: true });
  stage.addEventListener('pointercancel', onPointerCancel, { passive: true });

  const offVisibility = deps.onVisibilityChange
    ? deps.onVisibilityChange(() => {
        hidden = checkHidden();
        if (hidden) clearAutoTimer();
        else scheduleNext();
      })
    : (() => {
        if (typeof document === 'undefined') return () => undefined;
        const handler = (): void => {
          hidden = checkHidden();
          if (hidden) clearAutoTimer();
          else scheduleNext();
        };
        document.addEventListener('visibilitychange', handler);
        return () => document.removeEventListener('visibilitychange', handler);
      })();

  const offOnline = deps.onOnline
    ? deps.onOnline(() => {
        if (statusByIndex.get(currentIndex) === 'failed') requestSlide(currentIndex, true);
      })
    : (() => {
        if (typeof window === 'undefined') return () => undefined;
        const handler = (): void => {
          if (statusByIndex.get(currentIndex) === 'failed') requestSlide(currentIndex, true);
        };
        window.addEventListener('online', handler);
        return () => window.removeEventListener('online', handler);
      })();

  syncCaptionAndDots(false);
  syncPauseButton();
  requestSlide(0, false);

  return {
    node,
    pause,
    resume,
    next,
    prev,
    goTo: (index: number) => goTo(index, true),
    get state() {
      return { currentIndex, userPaused, hidden, reducedMotion, loadState, disposed, generation };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      clearAutoTimer();
      for (const ac of inFlight.values()) ac.abort();
      inFlight.clear();
      offVisibility();
      offOnline();
      node.removeEventListener('mouseenter', onMouseEnter);
      node.removeEventListener('mouseleave', onMouseLeave);
      node.removeEventListener('focusin', onFocusIn);
      node.removeEventListener('focusout', onFocusOut);
      node.removeEventListener('keydown', onKeyDown);
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerCancel);
      node.remove();
    },
  };
}
