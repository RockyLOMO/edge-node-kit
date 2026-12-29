/**
 * 弹窗、轻提示、粒子特效。
 * 这里的默认文案（关闭按钮、提示弹窗的标题和「知道啦」）走 bilingual() 的默认「英文 + 中文」：
 * 弹窗层拿不到存档里的语言模式，main.ts 接入后才会跟着「仅英文 / 中文在前」变。
 */
import { Child, h, mount } from './dom';
import { bilingual } from './education/bilingual';
import { renderIconSVG } from '../renderers/icons';
import { SceneScope } from './scope';

export type ToastKind = 'info' | 'gentle' | 'success';

let toastTimer: number | null = null;
/** message 可以是字符串，也可以是已经拼好的双语节点 */
export function toast(message: Child, kind: ToastKind = 'info', ms = 2400, opts: { suppressCelebration?: boolean } = {}): void {
  if (kind === 'gentle') {
    const existing = stack[stack.length - 1];
    if (existing?.el.dataset.overlay === 'notice') {
      mount(existing.body, h('p', null, message));
      return;
    }
    openModal({ title: '提示', titleContent: bilingual('Hint', '提示'), kind: 'notice', className: 'modal-notice',
      content: h('p', null, message), actions: [{ label: bilingual('Got It', '知道啦'), variant: 'cream' }] });
    return;
  }
  const el = document.getElementById('toast');
  if (!el) return;
  const dismiss = () => {
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = null;
    el.classList.remove('show');
  };
  mount(el, h('span', { role: 'status' }, message),
    h('button', { type: 'button', class: 'icon-pill-btn toast-dismiss', 'aria-label': 'Close 关闭提示', onclick: dismiss }, '×'));
  el.setAttribute('class', `toast-pill show toast-${kind}`);
  // 位置：顶部栏还在页面最上面时，优先放进顶部栏左右两组之间的空位——这样完全不压住下面的页签和内容；
  // 空位不够宽（窄屏、很长的提示）就贴在顶部栏正下方。页面滚走了就回到默认位置
  const hud = document.querySelector<HTMLElement>('.top-hud');
  const box = hud?.getBoundingClientRect();
  const left = hud?.querySelector<HTMLElement>('.hud-left')?.getBoundingClientRect();
  const right =
    hud?.querySelector<HTMLElement>('.hud-right-group')?.getBoundingClientRect() ??
    hud?.querySelector<HTMLElement>('.hud-coins')?.getBoundingClientRect();
  const pinned = !!box && box.top >= 0 && box.top <= 24;
  const inHud = pinned && !!left && !!right && right.left - left.right >= el.offsetWidth + 24;
  el.style.top = !pinned ? '' : inHud ? `${Math.round(box.top + (box.height - el.offsetHeight) / 2)}px` : `${Math.round(box.bottom + 8)}px`;
  el.style.left = inHud ? `${Math.round((left.right + right.left) / 2)}px` : '';
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(dismiss, ms);
  if (kind === 'success' && !opts.suppressCelebration) celebrate();
}

/** Successful status text without a particle effect. A caller can apply its own eligible feedback. */
export function showSuccessToast(message: Child, ms = 2400): void {
  toast(message, 'success', ms, { suppressCelebration: true });
}

// ───────────────────── 弹窗 ─────────────────────
export type ButtonVariant = 'pink' | 'purple' | 'gold' | 'mint' | 'cream';
export interface ModalAction {
  label: Child;
  variant?: ButtonVariant;
  onClick?: () => void;
  /** 点击后保持弹窗打开 */
  keepOpen?: boolean;
}
export interface ModalOptions {
  title?: string;
  titleContent?: Child;
  closeContent?: Child;
  content: Child | Child[];
  actions?: ModalAction[];
  closable?: boolean;
  onClose?: () => void;
  className?: string;
  kind?: 'catalog' | 'activity' | 'dialogue' | 'reward' | 'settings' | 'notice';
}
export interface ModalHandle {
  el: HTMLElement;
  body: HTMLElement;
  setActions: (actions: ModalAction[]) => void;
  close: () => void;
}

const stack: ModalHandle[] = [];
const changeListeners = new Set<() => void>();

/** 关闭按钮的无障碍名称：跟着按钮上实际显示的双语文字走（默认是「Close 关闭」） */
function closeButtonName(label: Child): string {
  if (label instanceof HTMLElement && label.classList.contains('bilingual-label')) {
    return [...label.children].map((part) => part.textContent?.trim() ?? '').filter(Boolean).join(' ');
  }
  const text = typeof label === 'string' ? label : label instanceof Node ? label.textContent ?? '' : '';
  return text.trim() || 'Close 关闭';
}

function updateModalLayers(): void {
  const top = stack[stack.length - 1];
  document.getElementById('app')?.toggleAttribute('inert', Boolean(top));
  for (const layer of stack) layer.el.toggleAttribute('inert', layer !== top);
}

export function hasOpenModal(): boolean {
  return stack.length > 0;
}
export function onModalChange(fn: () => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

export function candyBtn(label: Child, variant: ButtonVariant = 'cream', onClick?: (event: MouseEvent) => void, extra: PropsLike = {}): HTMLButtonElement {
  const { class: extraClass, ...rest } = extra;
  const classes = ['candy-btn', `btn-${variant}`, ...(typeof extraClass === 'string' ? extraClass.split(/\s+/) : [])].filter(Boolean).join(' ');
  const el = h('button', { type: 'button', ...rest, class: classes, onclick: onClick }, label) as HTMLButtonElement;
  return el;
}
type PropsLike = Record<string, unknown>;

export function openModal(opts: ModalOptions): ModalHandle {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop open';
  if (opts.kind) backdrop.dataset.overlay = opts.kind;
  const actions: ModalAction[] = opts.actions ? [...opts.actions] : [];
  const handle: ModalHandle = {
    el: backdrop,
    body: undefined as unknown as HTMLElement,
    setActions: (next) => {
      actions.length = 0;
      actions.push(...next);
      renderActions();
    },
    close: () => closeModal(handle),
  };
  const box = h(`div`, { class: `modal-box ${opts.className ?? ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title ?? 'Dialog 对话框' });
  const closeLabel = opts.closeContent ?? bilingual('Close', '关闭');
  const header = h('div', { class: 'modal-header' },
    h('div', { class: 'modal-title' }, opts.titleContent ?? opts.title ?? ''),
    opts.closable === false ? null : h('button', { type: 'button', class: 'icon-pill-btn', 'aria-label': closeButtonName(closeLabel), onclick: () => handle.close() }, opts.closeContent ? closeLabel : ['✕ ', closeLabel]),
  );
  const body = h('div', { class: 'modal-body' });
  mount(body, ...(Array.isArray(opts.content) ? opts.content : [opts.content]));
  const footer = h('div', { class: 'modal-actions' });
  const renderActions = () => {
    mount(footer);
    for (const a of actions) {
      footer.appendChild(
        candyBtn(a.label, a.variant ?? 'cream', () => {
          a.onClick?.();
          if (!a.keepOpen) handle.close();
        }),
      );
    }
  };
  renderActions();
  handle.body = body;
  mount(box, header, body, footer);
  backdrop.appendChild(box);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop && opts.closable !== false) handle.close();
  });
  const root = document.getElementById('modal-root');
  root?.appendChild(backdrop);
  const prevFocus = document.activeElement as HTMLElement | null;
  stack.push(handle);
  updateModalLayers();
  changeListeners.forEach((fn) => fn());
  const focusTimer = window.setTimeout(() => {
    if (stack[stack.length - 1] !== handle) return;
    const first = box.querySelector<HTMLElement>('button:not(:disabled), input, select, [tabindex="0"]');
    first?.focus({ preventScroll: true });
  }, 30);
  const onKey = (e: KeyboardEvent) => {
    if (stack[stack.length - 1] !== handle) return;
    if (e.key === 'Escape' && opts.closable !== false) {
      e.preventDefault();
      handle.close();
    } else if (e.key === 'Tab') {
      // 焦点留在弹窗里
      const focusable = [...box.querySelectorAll<HTMLElement>('button, input, select, [tabindex="0"]')].filter((n) => !n.hasAttribute('disabled'));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  document.addEventListener('keydown', onKey);
  (backdrop as HTMLElement & { _cleanup?: () => void })._cleanup = () => {
    window.clearTimeout(focusTimer);
    document.removeEventListener('keydown', onKey);
    opts.onClose?.();
    const top = stack[stack.length - 1];
    if (prevFocus?.isConnected && (!top || top.el.contains(prevFocus))) {
      prevFocus.focus({ preventScroll: true });
    }
  };
  return handle;
}

export function closeModal(handle?: ModalHandle): void {
  const target = handle ?? stack[stack.length - 1];
  if (!target || !stack.includes(target)) return;
  stack.splice(stack.indexOf(target), 1);
  updateModalLayers();
  (target.el as HTMLElement & { _cleanup?: () => void })._cleanup?.();
  target.el.remove();
  changeListeners.forEach((fn) => fn());
}

export function closeAllModals(): void {
  while (stack.length) closeModal(stack[stack.length - 1]);
}

// ───────────────────── 粒子特效（76 号：统一 PixiFxLayer GPU 对象池，删除 DOM emoji 粒子） ─────────────────────

const systemReducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 是否播放粒子特效：系统开了「减少动效」或家长在设置里关掉动效时都不播 */
export function motionOn(): boolean {
  return document.documentElement.dataset.motion !== 'off' && !systemReducedMotion();
}

/** 在某个元素（或页面坐标）周围绽开一圈星光（GPU Pixi 粒子；symbols 参数仅为旧调用签名兼容保留） */
export function burst(target: Element | { x: number; y: number }, _symbols?: string[], count = 14): void {
  if (!motionOn()) return;
  let x: number;
  let y: number;
  if (target instanceof Element) {
    const r = target.getBoundingClientRect();
    x = r.left + r.width / 2;
    y = r.top + r.height / 2;
  } else {
    x = target.x;
    y = target.y;
  }
  void import('./scene/rendering/pixiScreenFx')
    .then(({ sharedScreenFx }) => { sharedScreenFx.burstAtClient(x, y, { count }); })
    .catch(() => undefined);
}

/** 全屏轻庆祝（GPU Pixi 彩纸与星光；取代旧往 #fx-layer 塞 emoji <div> 的实现） */
export function celebrate(): void {
  if (!motionOn()) return;
  const x = window.innerWidth * 0.5;
  const y = window.innerHeight * 0.42;
  void import('./scene/rendering/pixiScreenFx')
    .then(({ sharedScreenFx }) => {
      sharedScreenFx.burstAtClient(x, y, { count: 24, kinds: ['star', 'heart', 'petal'] });
      sharedScreenFx.confettiAtClient(x, y + 40, { countPerSide: 10 });
    })
    .catch(() => undefined);
}

// ───────────────────── 金币飞向顶部栏（GSAP motionTimeline 暂停时间线 + HUD 可见时钟采样） ─────────────────────
const COIN_FLY = renderIconSVG('coin', 24);
const HUD_BUMP_MS = 450;
/** 最后一批金币落进徽章的时刻；在此之前星星币数字变了也不单独弹跳，免得弹两次 */
let landingAt = 0;

type HudGsap = typeof import('./motion/motionTimeline') extends { preloadMotionTimeline: () => Promise<infer R> } ? NonNullable<R> : never;

interface ActiveHudTimeline {
  timeline: { totalTime(t: number, suppressEvents?: boolean): unknown; kill(): void };
  context: { revert(): void } | null;
  durationSec: number;
  elapsedSec: number;
  clean: () => void;
}

let hudScope: SceneScope | null = null;
let hudRaf: { pause(): void; resume(): void } | null = null;
const activeHudTimelines: ActiveHudTimeline[] = [];

function ensureHudMotion(): void {
  if (hudScope) return;
  hudScope = new SceneScope();
  const raf = hudScope.raf((dtMs) => {
    const step = Math.max(0, Math.min(100, Number.isFinite(dtMs) ? dtMs : 16.67)) / 1000;
    for (let i = activeHudTimelines.length - 1; i >= 0; i -= 1) {
      const item = activeHudTimelines[i]!;
      if (!motionOn()) {
        item.context?.revert();
        item.timeline.kill();
        activeHudTimelines.splice(i, 1);
        item.clean();
        continue;
      }
      item.elapsedSec += step;
      if (item.elapsedSec >= item.durationSec) {
        item.timeline.totalTime(item.durationSec, true);
        item.context?.revert();
        item.timeline.kill();
        activeHudTimelines.splice(i, 1);
        item.clean();
      } else {
        item.timeline.totalTime(item.elapsedSec, true);
      }
    }
    if (activeHudTimelines.length === 0) hudRaf?.pause();
  }, { pauseWhenHidden: true, pauseWhenOverlay: false });
  raf.pause();
  hudRaf = raf;
  hudScope.own(() => { activeHudTimelines.length = 0; });
}

function runHudTimeline(durationSec: number, build: (gsap: HudGsap, tl: ReturnType<HudGsap['timeline']>) => void, clean: () => void): void {
  ensureHudMotion();
  const entry: ActiveHudTimeline = { timeline: { totalTime: () => undefined, kill: () => undefined }, context: null, durationSec, elapsedSec: 0, clean };
  let built = false;
  void import('./motion/motionTimeline')
    .then(({ preloadMotionTimeline }) => preloadMotionTimeline())
    .then((lib) => {
      if (!lib || entry.elapsedSec >= durationSec || !activeHudTimelines.includes(entry)) return;
      const tl = lib.timeline({ paused: true });
      const ctx = lib.context(() => { build(lib, tl); });
      entry.timeline = tl;
      entry.context = ctx;
      entry.elapsedSec = 0;
      tl.totalTime(0, true);
      built = true;
      hudRaf?.resume();
    })
    .catch(() => undefined);
  void built;
  if (entry.elapsedSec === 0) activeHudTimelines.push(entry);
  hudRaf?.resume();
}

/**
 * 奖励发放时，从触发位置（页面坐标）飞出几枚星星币，落进顶部栏的星星币徽章，并让徽章弹一下。
 * 关闭了动效（家长的设置或系统的「减少动效」）时什么都不做。
 * 动效表现由 GSAP 暂停时间线在 HUD 可见时钟上采样（无独立 CSS @keyframes 补间）。
 */
export function flyCoinsToHud(originX: number, originY: number, count = 5): void {
  if (!motionOn()) return;
  const target =
    document.querySelector<HTMLElement>('[data-open-wallet="true"]') ??
    document.querySelector<HTMLElement>('[data-hud="coins"]')?.closest<HTMLElement>('.stat-badge');
  const fx = document.getElementById('fx-layer');
  if (!target || !fx) return;
  const rect = target.getBoundingClientRect();
  const txBase = rect.left + rect.width / 2;
  const tyBase = rect.top + rect.height / 2;
  if (fx.querySelectorAll('.fx-coin-fly').length > 28) return;
  const coins = Math.min(count, 7);
  const nodes: HTMLElement[] = [];
  const fromPoints: Array<{ sx: number; sy: number }> = [];
  for (let i = 0; i < coins; i++) {
    const coin = document.createElement('span');
    coin.className = 'fx-coin-fly';
    const sx = originX + (Math.random() - 0.5) * 44;
    const sy = originY + (Math.random() - 0.5) * 28;
    coin.style.left = `${sx}px`;
    coin.style.top = `${sy}px`;
    coin.style.animation = 'none';
    coin.style.transform = 'translate(0px, 0px)';
    coin.innerHTML = COIN_FLY;
    fx.appendChild(coin);
    nodes.push(coin);
    fromPoints.push({ sx, sy });
  }
  landingAt = Date.now() + 560 + (coins - 1) * 55;
  const totalSec = (560 + (coins - 1) * 55) / 1000;
  runHudTimeline(totalSec, (_lib, tl) => {
    nodes.forEach((node, i) => {
      const { sx, sy } = fromPoints[i]!;
      const dx = txBase - sx;
      const dy = tyBase - sy;
      const at = (i * 55) / 1000;
      tl.fromTo(node, { x: 0, y: 0, scale: 0.9, opacity: 0.95 }, {
        x: dx * 0.45, y: dy * 0.42 - 34, scale: 1.08, opacity: 1, duration: 0.24, ease: 'power2.out', immediateRender: false,
      }, at).to(node, { x: dx, y: dy, scale: 0.72, opacity: 0.2, duration: 0.3, ease: 'power2.in' }, at + 0.24);
    });
  }, () => {
    landingAt = 0;
    for (const node of nodes) node.remove();
    bumpCoinHud();
  });
  void fromPoints;
}

/** 从某个控件（刚点的按钮）中心飞出金币 */
export function flyCoinsFrom(el: Element | null, count = 5): void {
  if (!el || !motionOn()) return;
  const r = el.getBoundingClientRect();
  flyCoinsToHud(r.left + r.width / 2, r.top + r.height / 2, count);
}

/** 有金币正飞向徽章：这时星星币数字变了不用再单独弹一次 */
export function coinsLanding(): boolean {
  return Date.now() < landingAt;
}

/** 让顶部栏的星星币徽章弹一下（关闭动效时什么都不做；GSAP 采样回弹 + is-bump 标记） */
export function bumpCoinHud(): void {
  if (!motionOn()) return;
  const target =
    document.querySelector<HTMLElement>('[data-open-wallet="true"]') ??
    document.querySelector<HTMLElement>('[data-hud="coins"]')?.closest<HTMLElement>('.stat-badge');
  if (!target) return;
  target.classList.add('is-bump');
  runHudTimeline(HUD_BUMP_MS / 1000, (lib, tl) => {
    void lib;
    tl.fromTo(target, { scale: 1.18 }, { scale: 1, duration: HUD_BUMP_MS / 1000, ease: 'elastic.out(1, 0.5)', immediateRender: false });
  }, () => {
    target.classList.remove('is-bump');
    target.style.transform = '';
  });
}
