/**
 * 单测用的轻量纯 Node SVG 节点模拟（零外部 DOM 依赖），严格测试节点引用身份与 DOM 写次数。
 * 原来写在 doc39RenderEngine.test.ts 里；43 号 A5 的空间索引用例也要用它，所以提到这里共用。
 *
 * 57 号宠物 adapter（tests/dynamic-visual/adapters/pet.ts）追加的部分（原有行为不变）：
 * - querySelector / querySelectorAll 支持一般选择器（tag / #id / .class / [attr] / [attr="v"]，逗号分组任一命中），
 *   原来的 [data-layer="x"] 直接子节点查找和 querySelectorAll() 不带参数的行为一字不改；
 * - matches / closest / hasAttribute / dataset：生产 rig（bindAnimalRig / ActorGaitRig）在真 DOM 上用到的最小集合；
 * - parseFakeSvg：把生产渲染器输出的标记解析成这棵树（class 进 classes，<path> 按 d 预估 data-bbox）。
 */
export class FakeSvgEl {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = { display: '' };
  readonly classes = new Set<string>();
  readonly children: FakeSvgEl[] = [];
  parentNode: FakeSvgEl | null = null;

  constructor(tag: string) {
    this.tagName = tag;
  }

  get classList() {
    return {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (this.classes.has(cls)) this.classes.delete(cls);
          else this.classes.add(cls);
        } else if (force) {
          this.classes.add(cls);
        } else {
          this.classes.delete(cls);
        }
      },
      contains: (cls: string) => this.classes.has(cls),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  get firstElementChild(): FakeSvgEl | null {
    return this.children[0] ?? null;
  }
  get previousElementSibling(): FakeSvgEl | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }
  get nextElementSibling(): FakeSvgEl | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
  }
  appendChild(child: FakeSvgEl): FakeSvgEl {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: FakeSvgEl, ref: FakeSvgEl | null): FakeSvgEl {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  /** 生产节点会在根上挂 click / keydown 监听（SceneNpcLayer 等）：单测不派发事件，这里只留空实现并记录 */
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  /** data-* 属性的 dataset 视图（camCase → data-kebab-case）；生产 rig 经它读 data-limb / data-ends 等 */
  get dataset(): Record<string, string | undefined> {
    const self = this;
    return new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (typeof prop !== 'string') return undefined;
          const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          return self.attrs.get(`data-${kebab}`);
        },
      },
    );
  }
  /** 是否匹配选择器：tag / #id / .class / [attr] / [attr="v"] 的组合，逗号分组任一命中即真 */
  matches(selector: string): boolean {
    return matchesFakeSvg(this, selector);
  }
  closest(selector: string): FakeSvgEl | null {
    let cur: FakeSvgEl | null = this;
    while (cur) {
      if (matchesFakeSvg(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(sel: string): FakeSvgEl | null {
    // 原有行为原样保留：[data-layer="x"] 只在直接子节点里找
    const m = sel.match(/^\[data-layer="([^"]+)"\]$/);
    if (m) {
      return this.children.find((c) => c.getAttribute('data-layer') === m[1]) ?? null;
    }
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(selector?: string): FakeSvgEl[] {
    const all: FakeSvgEl[] = [];
    const walk = (node: FakeSvgEl) => {
      for (const ch of node.children) {
        if (selector === undefined || matchesFakeSvg(ch, selector)) all.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return all;
  }
}

/** 单个简单选择器（不含逗号、不含组合符）是否命中：tag / #id / .class / [attr] / [attr="v"] */
function matchesSimpleSelector(el: FakeSvgEl, selector: string): boolean {
  const attrs: Array<{ name: string; value?: string }> = [];
  const rest = selector.replace(/\[([\w:-]+)(?:="([^"]*)")?\]/g, (_m, name: string, value?: string) => {
    attrs.push({ name, ...(value !== undefined ? { value } : {}) });
    return '';
  });
  for (const { name, value } of attrs) {
    const actual = el.getAttribute(name);
    if (actual === null) return false;
    if (value !== undefined && actual !== value) return false;
  }
  const id = rest.match(/#([\w-]+)/);
  if (id && el.getAttribute('id') !== id[1]) return false;
  for (const cls of rest.match(/\.([\w-]+)/g) ?? []) {
    if (!el.classes.has(cls.slice(1))) return false;
  }
  const tag = rest.replace(/[#.][\w-]+/g, '').trim();
  if (tag && el.tagName !== tag) return false;
  return true;
}

/** 选择器匹配（逗号分组任一命中即真）；空选择器不命中任何节点 */
export function matchesFakeSvg(el: FakeSvgEl, selector: string): boolean {
  return selector
    .split(',')
    .some((part) => part.trim().length > 0 && matchesSimpleSelector(el, part.trim()));
}

/**
 * <path> 的保守包围盒：取 d 里所有数字两两成点后的最小 / 最大（控制点、圆弧半径和标志位都算进来，
 * 所以只会比真实 getBBox 大，不会小）。假 DOM 只用它判断「有没有尺寸」和给包围盒中心；锚点位置都走显式参考点。
 */
export function fakePathBBox(d: string | null | undefined): [number, number, number, number] | null {
  if (!d) return null;
  const nums = d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
  if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) return null;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    xs.push(nums[i]!);
    ys.push(nums[i + 1]!);
  }
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = Math.max(...xs) - minX;
  const h = Math.max(...ys) - minY;
  return [minX, minY, w, h];
}

const TAG_RE = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:="[^"]*")?)*)\s*(\/?)>/g;
const ATTR_RE = /([^\s=/>]+)(?:="([^"]*)")?/g;

/**
 * 把一段 SVG 标记解析成 FakeSvgEl 树（根节点由 rootTag 给，标记本身可以带也可以不带根标签）。
 * 只认生产渲染器的写法：双引号属性、自闭合图元、注释。class 属性同步进 classes（选择器按 classes 匹配）；
 * <path> 按 d 预估 data-bbox，让假 DOM 的几何读取器对纯路径的爪 / 耳 / 尾也有尺寸。
 */
export function parseFakeSvg(markup: string, rootTag = 'svg'): FakeSvgEl {
  const root = new FakeSvgEl(rootTag);
  const stack: FakeSvgEl[] = [root];
  let m: RegExpExecArray | null;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(markup)) !== null) {
    if (m[0]!.startsWith('<!--')) continue;
    if (m[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const el = new FakeSvgEl(m[2]!);
    const attrText = m[3] ?? '';
    ATTR_RE.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = ATTR_RE.exec(attrText)) !== null) el.attrs.set(am[1]!, am[2] ?? '');
    const cls = el.attrs.get('class');
    if (cls) for (const c of cls.split(/\s+/)) if (c) el.classes.add(c);
    if (el.tagName === 'path' && !el.attrs.has('data-bbox')) {
      const box = fakePathBBox(el.attrs.get('d'));
      if (box) el.attrs.set('data-bbox', box.join(' '));
    }
    const parent = stack[stack.length - 1]!;
    el.parentNode = parent;
    parent.children.push(el);
    if (m[4] !== '/') stack.push(el);
  }
  return root;
}

export function makeWorldSvg(): FakeSvgEl {
  const svg = new FakeSvgEl('svg');
  svg.setAttribute('viewBox', '0 0 600 360');
  for (const layer of ['environment', 'static-objects', 'y-sorted', 'foreground', 'fx', 'interaction']) {
    const g = new FakeSvgEl('g');
    g.setAttribute('data-layer', layer);
    svg.appendChild(g);
  }
  return svg;
}

export function makeEntityNode(id: string) {
  const root = new FakeSvgEl('g');
  root.setAttribute('data-entity-id', id);
  const flipEl = new FakeSvgEl('g');
  const animEl = new FakeSvgEl('g');
  const artEl = new FakeSvgEl('g');
  animEl.appendChild(artEl);
  flipEl.appendChild(animEl);
  root.appendChild(flipEl);
  return {
    root: root as unknown as SVGGElement,
    flipEl: flipEl as unknown as SVGGElement,
    animEl: animEl as unknown as SVGGElement,
    artEl: artEl as unknown as SVGGElement,
    rawRoot: root,
  };
}
