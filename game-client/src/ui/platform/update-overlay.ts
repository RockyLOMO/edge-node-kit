/**
 * 「有新版本」遮罩层：新版本已经在后台装好时盖住整个页面——不能操作、不能取消，
 * 倒计时 3 秒后自动让新版本接管并重新加载。只在页面没有待确认的业务操作时更新。
 */
import { h, mount } from '../dom';

/** 从发现新版本到自动刷新的秒数 */
export const UPDATE_COUNTDOWN_S = 3;
const GUARD_KEY = 'dreamtown.autoUpdate';
/** 刚自动刷新过又发现「新版本」，多半是刷新后没有切到新版本：这个页签不再自动刷新，免得页面来回重载 */
const GUARD_MS = 30_000;

/** 这个页签上一次自动刷新的时刻（刷新之后 sessionStorage 还在）；读不了存储就当作没刷新过 */
function lastAutoUpdateAt(): number {
  try {
    const at = Number(sessionStorage.getItem(GUARD_KEY));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

/** 让等待中的新版本立刻接管，然后重新加载页面（这样导航请求由新版本处理，拿到新的 index.html） */
async function reloadIntoNewVersion(canReload: () => boolean, defer: () => void): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const waiting = registration?.waiting;
    if (waiting) {
      await new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
        waiting.postMessage({ type: 'SKIP_WAITING' });
        window.setTimeout(resolve, 3000);
      });
    }
  } catch {
    /* 拿不到注册信息：直接刷新 */
  }
  if (canReload()) window.location.reload();
  else defer();
}

export function showUpdateOverlay(canReload: () => boolean = () => true, onDeferred?: () => void): void {
  if (!canReload()) return;
  if (document.getElementById('update-overlay')) return;
  if (Date.now() - lastAutoUpdateAt() < GUARD_MS) return;
  try {
    sessionStorage.setItem(GUARD_KEY, String(Date.now()));
  } catch {
    /* 存储不可用：照样更新，只是没有防重复刷新的保护 */
  }

  const count = h('span', { class: 'update-count', 'aria-hidden': 'true' }, String(UPDATE_COUNTDOWN_S));
  const line = h('p', { class: 'update-line' }, count, '秒后自动更新');
  const fill = h('div', { class: 'update-bar-fill' });
  const overlay = h(
    'div',
    { id: 'update-overlay', class: 'update-overlay', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'update-overlay-title', tabindex: '-1' },
    h(
      'div',
      { class: 'modal-box update-box' },
      h('div', { class: 'modal-header' }, h('h2', { id: 'update-overlay-title', class: 'modal-title' }, '✨️ 游戏有新版本')),
      h(
        'div',
        { class: 'modal-body' },
        line,
        h('div', { class: 'update-bar', 'aria-hidden': 'true' }, fill),
        h('p', { class: 'muted small' }, '页面将重新打开，届时请联网选择角色。'),
      ),
    ),
  );
  document.body.appendChild(overlay);
  // 不能操作：遮罩层盖住整个屏幕接住所有点击；下面几层标成 inert，按键也在这里拦下（Esc、Tab、回车都不起作用）
  for (const id of ['app', 'modal-root', 'loading-root']) document.getElementById(id)?.setAttribute('inert', '');
  const blockKeys = (event: KeyboardEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener('keydown', blockKeys, true);
  overlay.focus({ preventScroll: true });
  // 进度条从满到空正好走完倒计时（系统的「减少动效」和家长关掉动效时直接跳格，不走动画）
  void fill.offsetWidth;
  fill.style.width = '0%';

  const deadline = Date.now() + UPDATE_COUNTDOWN_S * 1000;
  const timer = window.setInterval(() => {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left > 0) {
      if (count.textContent !== String(left)) count.textContent = String(left);
      return;
    }
    window.clearInterval(timer);
    mount(line, '正在更新，马上就好…');
    line.classList.add('muted');
    const defer = () => {
      overlay.remove();
      for (const id of ['app', 'modal-root', 'loading-root']) document.getElementById(id)?.removeAttribute('inert');
      document.removeEventListener('keydown', blockKeys, true);
      onDeferred?.();
    };
    if (!canReload()) defer();
    else void reloadIntoNewVersion(canReload, defer);
  }, 200);
}
