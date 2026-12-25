/**
 * Hash 路由：#/boutique 这样的地址在任意静态托管（根目录或子路径）下刷新都不会 404。
 */

export function parseHash(): { path: string; parts: string[] } {
  const raw = window.location.hash.replace(/^#/, '');
  const clean = raw.split('?')[0] ?? '';
  const path = clean.startsWith('/') ? clean : `/${clean}`;
  const parts = path.split('/').filter(Boolean);
  return { path, parts };
}

let requested: string | null = null;

/** 只消费本次显式导航，不把手工输入或浏览器返回当成角色已经抵达门户。 */
export function consumeRouteIntent(path: string): boolean {
  const accepted = requested === path;
  requested = null;
  return accepted;
}

export function restoreRoute(path: string): void {
  history.replaceState(history.state, '', '#' + (path.startsWith('/') ? path : '/' + path));
}

/** 去某个地址。已经在该地址上时什么都不做：不重新挂载场景，界面状态不丢。 */
export function navigate(path: string): void {
  const target = path.startsWith('/') ? path : `/${path}`;
  if (parseHash().path === target) return;
  requested = target;
  window.location.hash = target;
}

/** 重新走一遍当前地址的路由（例如另一个窗口关掉之后重试） */
export function reroute(): void {
  const { path, parts } = parseHash();
  window.dispatchEvent(new CustomEvent<{ path: string; parts: string[] }>('dreamtown:route', { detail: { path, parts } }));
}

export function startRouter(handler: (path: string, parts: string[]) => void): () => void {
  const listener = () => {
    const { path, parts } = parseHash();
    handler(path, parts);
  };
  const explicit = (e: Event) => {
    const detail = (e as CustomEvent<{ path: string; parts: string[] }>).detail;
    handler(detail.path, detail.parts);
  };
  window.addEventListener('hashchange', listener);
  window.addEventListener('dreamtown:route', explicit);
  return () => {
    window.removeEventListener('hashchange', listener);
    window.removeEventListener('dreamtown:route', explicit);
  };
}
