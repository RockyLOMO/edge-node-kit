/**
 * 轻量 DOM 工具。不用字符串拼 HTML 来放用户输入：昵称等文本一律走 textContent。
 */
export type Child = Node | string | number | null | undefined | false | Child[];
export type Props = Record<string, unknown>;

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const PROPERTY_ATTRS = new Set(['id', 'title', 'alt', 'name', 'type', 'href', 'src', 'accept', 'download', 'placeholder', 'value', 'step']);

function applyProps(el: Element, props: Props): void {
  for (const key of Object.keys(props)) {
    const v = props[key];
    if (v === null || v === undefined || v === false) continue;
    if (key === 'class' || key === 'className') {
      // 已有 class（例如 svgNode 包进来的渲染器输出）时合并保留，不用新的盖掉
      const existing = el.getAttribute('class')?.split(/\s+/).filter(Boolean) ?? [];
      el.setAttribute('class', [...new Set([...existing, ...String(v).split(/\s+/).filter(Boolean)])].join(' '));
    }
    else if (key === 'style') {
      if (typeof v === 'string') (el as HTMLElement).style.cssText = v;
      else Object.assign((el as HTMLElement).style, v as CSSStyleDeclaration);
    } else if (key === 'dataset') Object.assign((el as HTMLElement).dataset, v as Record<string, string>);
    else if (key === 'text') el.textContent = String(v);
    else if (key === 'html') el.innerHTML = String(v); // 只用于项目自己的渲染器输出
    else if (key.startsWith('on') && typeof v === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), v as EventListener);
    } else if (el.namespaceURI !== SVG_NAMESPACE && key in el && (typeof v !== 'string' || PROPERTY_ATTRS.has(key))) {
      (el as unknown as Record<string, unknown>)[key] = v;
    } else {
      // SVG geometry exposes read-only animated DOM objects. Writing the
      // serialized attribute lets the browser update each object's baseVal.
      el.setAttribute(key, String(v));
    }
  }
}

function appendChildren(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) appendChildren(parent, c);
    else if (c instanceof Node) parent.appendChild(c);
    else parent.appendChild(document.createTextNode(String(c)));
  }
}

export function h(tag: string, props?: Props | null, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  if (props) applyProps(el, props);
  appendChildren(el, children);
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** 清空 parent 并放入新的子节点 */
export function mount(parent: Element, ...children: Child[]): Element {
  clear(parent);
  appendChildren(parent, children);
  return parent;
}

function controlName(el: HTMLElement): string | null {
  if ((el as HTMLButtonElement).disabled) return null;
  const label = el.getAttribute('aria-label');
  if (label) return `aria:${label}`;
  const text = (el.textContent ?? '').trim();
  return text ? `text:${text}` : null;
}

/**
 * 执行一段会重绘界面的代码，然后把键盘焦点放回同一个控件上（按无障碍名称匹配）。
 * 界面是整块重绘的，不这样做的话按一次回车焦点就丢了，键盘用户得从头再 Tab 一遍。
 * 焦点已经被别处接走（例如弹窗）时不抢回来。
 */
export function withKeptFocus(fn: () => void): void {
  const active = document.activeElement;
  const name = active instanceof HTMLElement ? controlName(active) : null;
  fn();
  if (!name || document.activeElement !== document.body) return;
  const again = [...document.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]')].find((el) => controlName(el) === name);
  again?.focus({ preventScroll: true });
}

export function frag(...children: Child[]): DocumentFragment {
  const f = document.createDocumentFragment();
  appendChildren(f, children);
  return f;
}

/** 把渲染器输出的 SVG 字符串变成节点（内容来自项目自己的渲染器或已校验的存档快照） */
export function svgNode(markup: string, attrs: Props | null = {}): SVGSVGElement {
  const host = document.createElement('div');
  host.innerHTML = typeof markup === 'string' ? markup.trim() : '';
  const node = host.firstElementChild;
  if (!(node instanceof SVGSVGElement)) {
    const placeholder = document.createElementNS(SVG_NAMESPACE, 'svg') as SVGSVGElement;
    placeholder.setAttribute('class', 'art-missing');
    placeholder.setAttribute('viewBox', '0 0 48 48');
    return placeholder;
  }
  applyProps(node, attrs ?? {});
  return node;
}

/**
 * 把项目渲染器输出的内部 SVG 片段（`<path>`/`<rect>`/内层 `<g>` 等子标记，不是 `<svg>` 根）装进一个真正的 `<g>` 节点。
 * 注意：svgNode 只接受根为 `<svg>` 的字符串（`<g>` 根在 HTML div.innerHTML 里会变成 HTMLUnknownElement 并回退成 `.art-missing` 空 svg），
 * 场景动态往 `<g>` 宿主里塞子节点或包 `<g>` 壳时统一用本函数（与 worldActorNode 同一套 SVG innerHTML 解析），禁止再用 `svgNode('<g...')`。
 */
export function svgGroup(innerMarkup: string, attrs: Props | null = {}): SVGGElement {
  const group = document.createElementNS(SVG_NAMESPACE, 'g');
  group.innerHTML = (innerMarkup ?? '').trim();
  applyProps(group, attrs ?? {});
  return group;
}

export function on<K extends keyof HTMLElementEventMap>(
  el: HTMLElement | SVGElement,
  type: K,
  fn: (event: HTMLElementEventMap[K]) => void,
  options?: AddEventListenerOptions,
): () => void {
  el.addEventListener(type, fn as EventListener, options);
  return () => el.removeEventListener(type, fn as EventListener, options);
}

/** 长按：按满 ms 触发一次；提前松开或移开则取消。键盘上按住 Enter / 空格同样有效。 */
export function longPress(el: HTMLElement, ms: number, cb: () => void, progress?: (ratio: number) => void): () => void {
  let timer: number | null = null;
  let startedAt = 0;
  let raf = 0;
  const stop = () => {
    if (timer !== null) window.clearTimeout(timer);
    if (raf) cancelAnimationFrame(raf);
    timer = null;
    raf = 0;
    progress?.(0);
  };
  const start = () => {
    stop();
    startedAt = performance.now();
    progress?.(0.02);
    const tick = () => {
      const ratio = Math.min(1, (performance.now() - startedAt) / ms);
      progress?.(ratio);
      if (ratio < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    timer = window.setTimeout(() => {
      timer = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      progress?.(0);
      cb();
    }, ms);
  };
  const isHoldKey = (e: KeyboardEvent) => e.key === 'Enter' || e.key === ' ';
  const offs = [
    on(el, 'pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      start();
    }),
    on(el, 'pointerup', stop),
    on(el, 'pointercancel', stop),
    on(el, 'pointerleave', stop),
    on(el, 'contextmenu', (e) => e.preventDefault()),
    on(el, 'keydown', (e) => {
      if (!isHoldKey(e) || e.repeat) return;
      e.preventDefault();
      start();
    }),
    on(el, 'keyup', (e) => {
      if (isHoldKey(e)) stop();
    }),
    on(el, 'blur', stop),
  ];
  return () => offs.forEach((off) => off());
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

export function readFileText(file: File, maxBytes: number): Promise<string | null> {
  if (file.size > maxBytes) return Promise.resolve(null);
  return file.text().catch(() => null);
}

export function downloadBlob(filename: string, blob: Blob): boolean {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  } catch {
    return false;
  }
}

export function downloadText(filename: string, text: string): boolean {
  return downloadBlob(filename, new Blob([text], { type: 'application/json;charset=utf-8' }));
}

/** 把指针位置换算成 SVG 视区坐标 */
export function svgPoint(svg: SVGSVGElement, clientX: number, clientY: number): { x: number; y: number } {
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: 0, y: 0 };
  const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
  return { x: p.x, y: p.y };
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function formatTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}
