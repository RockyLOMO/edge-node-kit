/**
 * 离线外壳（Service Worker）的注册和版本更新：只在正式构建里启用，并且要等它真正接管页面才算「可以离线重开」。
 * 开发服务器没有 sw.js（也不该有，否则会挡住热更新）；不支持 Service Worker、不是安全上下文（HTTPS 或 localhost）
 * 或尚未接管时 ready 为 false。注册失败不影响已有 controller。
 *
 * 更新：新版本由浏览器在后台整套装好（预缓存）后进入等待。页面在没有待确认业务操作后显示更新提示，
 * 倒计时 3 秒后让新版本接管并重新加载（showUpdateOverlay）；另一个页签已经切过去时，这个页面也跟着刷新。
 */
const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
const CHECK_INTERVAL_MS = 60_000;

export interface OfflineShell {
  /** SW 已经接管页面：断网可打开静态登录页 */
  readonly ready: boolean;
  dispose(): void;
  /** 主动检查有没有新版本（回到前台或定期调用；一分钟内不重复查） */
  check: () => void;
}

/** 正式构建（vite build）才是 true；端到端测试直接加载源码时没有 import.meta.env，按 false 处理 */
export function isProductionBuild(): boolean {
  return env?.PROD === true;
}

// 先返回句柄，不在登录路径等待安装。接管只由真实 controller 决定，慢安装不受超时影响。
export function registerOfflineShell(base: string, onUpdate: () => void): OfflineShell {
  let registration: ServiceWorkerRegistration | undefined;
  let lastCheck = 0;
  let controller: ServiceWorker | null = null;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let notified = false;
  const notify = () => {
    if (signal.aborted || notified) return;
    notified = true;
    onUpdate();
  };
  const shell: OfflineShell = {
    get ready() { return Boolean(controller); },
    dispose() {
      lifetime.abort();
      registration = undefined;
      controller = null;
    },
    check() {
      if (!registration || Date.now() - lastCheck < CHECK_INTERVAL_MS) return;
      lastCheck = Date.now();
      void registration.update().then(current => {
        if (current.waiting) notify();
      }).catch(() => undefined);
    },
  };
  if (!isProductionBuild() || typeof navigator === 'undefined' || !window.isSecureContext) return shell;

  async function install(): Promise<void> {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onController = () => {
      const previous = controller;
      controller = sw.controller;
      if (!controller || controller === previous) return;
      if (previous) notify();
      else {
        performance.clearMarks('dreamtown:offline-ready');
        performance.mark('dreamtown:offline-ready');
      }
    };
    sw.addEventListener('controllerchange', onController, { signal });
    onController();
    const current = await sw.register(new URL('sw.js', base).href, { scope: base });
    if (signal.aborted) return;
    registration = current;
    const track = () => {
      const worker = current.installing;
      if (!worker) return;
      const installed = () => {
        if (worker.state === 'installing') return;
        worker.removeEventListener('statechange', installed);
        if (worker.state === 'installed' && shell.ready) notify();
      };
      worker.addEventListener('statechange', installed, { signal });
      installed();
    };
    if (current.waiting) notify();
    current.addEventListener('updatefound', track, { signal });
    track();
  }
  void install().catch(() => { /* 不支持离线安装时仍可在线玩。 */ });
  return shell;
}
