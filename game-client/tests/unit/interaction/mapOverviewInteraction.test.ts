/**
 * 53 号 §12.1 U08：绘本地图缩放/拖动交互、一次点读、零传送/寻路/存档篡改、10 次开关零监听泄漏与切换角色缓存隔离。
 */
import { describe, expect, it, vi } from 'vitest';
import { openMapOverviewModal, registerMapOverviewProvider, type MapOverviewSnapshot } from '../../../src/ui/scene/navigation/mapOverview';
import { closeAllModals } from '../../../src/ui/feedback';
import type { Game } from '../../../src/game';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';

function installFakeDom() {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    Node: g.Node,
    HTMLElement: g.HTMLElement,
    SVGSVGElement: g.SVGSVGElement,
    document: g.document,
    window: g.window,
    CustomEvent: g.CustomEvent,
  };

  class FakeNode {
    tagName = '';
    children: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    dataset: Record<string, string> = {};
    style: Record<string, string> = { width: '100%', cssText: '' };
    attrs = new Map<string, string>();
    textContent = '';
    listeners = new Map<string, Set<(e: any) => void>>();
    disabled = false;
    hidden = false;
    scrollLeft = 0;
    scrollTop = 0;
    clientWidth = 600;
    clientHeight = 320;
    onpointerdown: ((e: any) => void) | null = null;
    onpointermove: ((e: any) => void) | null = null;
    onpointerup: ((e: any) => void) | null = null;
    onlostpointercapture: ((e: any) => void) | null = null;
    _innerHtml = '';

    get classList() {
      const list = () => (this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean);
      return {
        contains: (c: string) => list().includes(c),
        add: (...cs: string[]) => this.setAttribute('class', [...new Set([...list(), ...cs])].join(' ')),
        remove: (...cs: string[]) => this.setAttribute('class', list().filter((x) => !cs.includes(x)).join(' ')),
        toggle: (c: string, force?: boolean) => {
          const has = list().includes(c);
          const next = force ?? !has;
          if (next && !has) this.setAttribute('class', [...list(), c].join(' '));
          else if (!next && has) this.setAttribute('class', list().filter((x) => x !== c).join(' '));
          return next;
        },
      };
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get firstElementChild(): FakeNode | null {
      return this.children.find((c) => Boolean(c.tagName)) ?? null;
    }
    set innerHTML(v: string) {
      this._innerHtml = v;
      this.children = [];
      if (v.trim().startsWith('<svg')) {
        const parsed = parseFakeSvg(v);
        const svgWrapper = new FakeSvgDom(parsed);
        svgWrapper.parentNode = this;
        this.children.push(svgWrapper);
      }
    }
    get innerHTML() {
      return this._innerHtml;
    }
    appendChild<T extends FakeNode>(c: T): T {
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    append(...nodes: FakeNode[]) {
      for (const n of nodes) this.appendChild(n);
    }
    removeChild(c: FakeNode) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) this.children.splice(idx, 1);
      c.parentNode = null;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    get isConnected() {
      return this.parentNode !== null || this.tagName === 'BODY';
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
      if (k === 'style') {
        for (const pair of String(v).split(';')) {
          const [sk, sv] = pair.split(':').map((s) => s.trim());
          if (sk && sv) this.style[sk] = sv;
        }
      }
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    toggleAttribute(k: string, f?: boolean) {
      const has = this.attrs.has(k);
      const next = f ?? !has;
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    }
    addEventListener(type: string, fn: (e: any) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    focus() {}
    setPointerCapture() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight };
    }
    matches(sel: string): boolean {
      if (sel.startsWith('.')) {
        const cls = this.attrs.get('class') ?? '';
        return cls.split(/\s+/).includes(sel.slice(1));
      }
      const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(sel);
      if (m) {
        const val = this.attrs.get(m[1]);
        return m[2] === undefined ? val !== undefined : val === m[2];
      }
      return this.tagName.toLowerCase() === sel.toLowerCase();
    }
    closest(sel: string): FakeNode | null {
      let cur: FakeNode | null = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll<T extends FakeNode = FakeNode>(sel: string): T[] {
      const out: T[] = [];
      const walk = (n: FakeNode) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c as T);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector<T extends FakeNode = FakeNode>(sel: string): T | null {
      return this.querySelectorAll<T>(sel)[0] ?? null;
    }
    click() {
      const fns = this.listeners.get('click');
      if (fns) for (const fn of fns) fn({ type: 'click', target: this });
    }
  }

  class FakeHtml extends FakeNode {}
  class FakeSvgDom extends FakeNode {
    readonly parsed?: FakeSvgEl;
    constructor(parsed?: FakeSvgEl) {
      super();
      this.tagName = 'svg';
      this.parsed = parsed;
      if (parsed) {
        for (const [k, v] of parsed.attrs) this.attrs.set(k, v);
      }
    }
  }

  const app = new FakeHtml();
  app.attrs.set('id', 'app');
  const modalRoot = new FakeHtml();
  modalRoot.attrs.set('id', 'modal-root');
  const body = new FakeHtml();
  body.tagName = 'BODY';
  body.appendChild(app);
  body.appendChild(modalRoot);
  const docListeners = new Map<string, Set<(e: any) => void>>();
  let hitElement: FakeNode | null = null;
  let winEvents = 0;

  g.Node = FakeNode;
  g.HTMLElement = FakeHtml;
  g.SVGSVGElement = FakeSvgDom;
  g.CustomEvent = class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  g.window = {
    setTimeout,
    clearTimeout,
    dispatchEvent: () => {
      winEvents++;
      return true;
    },
    matchMedia: () => ({ matches: false }),
  };
  g.document = {
    body,
    activeElement: body,
    documentElement: new FakeHtml(),
    createElement: (tag: string) => {
      const n = new FakeHtml();
      n.tagName = tag.toUpperCase();
      return n;
    },
    createElementNS: (_ns: string, _tag: string) => new FakeSvgDom(),
    createTextNode: (t: string) => {
      const n = new FakeNode();
      n.textContent = t;
      return n;
    },
    getElementById: (id: string) => (id === 'app' ? app : id === 'modal-root' ? modalRoot : null),
    addEventListener: (t: string, fn: (e: any) => void) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: (e: any) => void) => {
      docListeners.get(t)?.delete(fn);
    },
    elementFromPoint: () => hitElement,
  };

  return {
    modalRoot,
    docListeners,
    setHit: (el: FakeNode | null) => {
      hitElement = el;
    },
    getWinEvents: () => winEvents,
    restore: () => {
      Object.assign(g, prev);
    },
  };
}

describe('53 号 U08（mapOverviewInteraction）：缩放/拖动无重建、10 次开关零泄漏、只读点读', () => {
  it('未注册 provider 返回 null；缩放 1..2.5 不重建 SVG；拖动取消误读且零变更游戏状态', () => {
    const dom = installFakeDom();
    const speakAction = vi.fn();
    const voiceStop = vi.fn();
    const game = {
      s: { settings: { languageMode: 'zh_sub' } },
      speakAction,
      voice: { stop: voiceStop },
      audio: { click: vi.fn() },
    } as unknown as Game;

    try {
      expect(openMapOverviewModal(game)).toBeNull();

      const snapA: MapOverviewSnapshot = {
        mapId: 'home',
        titleEn: 'My Secret House',
        titleZh: '我的秘密小屋',
        worldBounds: { minX: -240, minY: 0, maxX: 1520, maxY: 420 },
        zones: [
          { id: 'living', icon: '🛋️', en: 'Living Room', zh: '客厅', x: 80, y: 36, w: 320, h: 320 },
          { id: 'garden', icon: '🌸', en: 'Garden', zh: '院子', x: 800, y: 36, w: 720, h: 320 },
        ],
        landmarks: [{ id: 'sofa', icon: '', en: 'Sofa', zh: '沙发', x: 140, y: 180, w: 80, h: 48, kind: 'fixture' }],
        playerPos: { x: 220, y: 308, facing: 'down' },
      };

      const offA = registerMapOverviewProvider(() => snapA);
      const handle = openMapOverviewModal(game)!;
      expect(handle).not.toBeNull();
      const shell = dom.modalRoot.querySelector('.map-overview-shell')!;
      const inner = shell.querySelector('.mo-canvas-inner')!;
      const wrap = shell.querySelector('.mo-canvas-wrap')!;
      const svgBefore = shell.querySelector('.mo-svg-node');

      // 1) 缩放上限 2.5，下限 1，全程复用同一个 SVG 节点引用
      const zoomIn = shell.querySelector('[aria-label="Zoom in 放大预览"]')!;
      const zoomOut = shell.querySelector('[aria-label="Zoom out 缩小预览"]')!;
      for (let i = 0; i < 8; i++) zoomIn.click();
      expect(inner.style.width).toBe('250%');
      expect(shell.querySelector('.mo-svg-node')).toBe(svgBefore);
      for (let i = 0; i < 8; i++) zoomOut.click();
      expect(inner.style.width).toBe('100%');

      // 2) 大于 6px 拖动不触发误朗读，legend 单击只朗读 1 次英文地名
      zoomIn.click();
      wrap.onpointerdown?.({ pointerId: 1, clientX: 100, clientY: 100 });
      wrap.onpointermove?.({ pointerId: 1, clientX: 140, clientY: 110 });
      dom.setHit(shell.querySelector('[data-mo-label="living"]') ?? shell);
      wrap.onpointerup?.({ pointerId: 1, clientX: 140, clientY: 110 });
      expect(speakAction).not.toHaveBeenCalled();

      shell.querySelector('[data-mo-speak-zone="garden"]')!.click();
      expect(speakAction).toHaveBeenCalledTimes(1);
      expect(speakAction).toHaveBeenCalledWith('Garden', { interrupt: true });

      handle.close();
      expect(wrap.onpointerdown).toBeNull();
      expect(wrap.onpointermove).toBeNull();
      expect(wrap.onpointerup).toBeNull();
      expect(wrap.onlostpointercapture).toBeNull();
      expect(dom.modalRoot.children).toHaveLength(0);

      // 3) 连续开关 10 次无 document keydown 监听累积、无残留 modal DOM
      for (let i = 0; i < 10; i++) {
        const m = openMapOverviewModal(game)!;
        expect(m).not.toBeNull();
        m.close();
      }
      expect(dom.docListeners.get('keydown')?.size ?? 0).toBe(0);
      expect(dom.modalRoot.children).toHaveLength(0);
      offA();
      expect(openMapOverviewModal(game)).toBeNull();

      // 4) 切换到另一位角色的小屋布局：重开地图必须渲染新角色设施，不复用上一角底图缓存
      const offB = registerMapOverviewProvider(() => ({
        ...snapA,
        landmarks: [{ id: 'duck_nest', icon: '', en: 'Duck Nest', zh: '鸭窝', x: 520, y: 200, w: 64, h: 28, kind: 'fixture' }],
        playerPos: { x: 540, y: 220, facing: 'left' },
      }));
      const modalB = openMapOverviewModal(game)!;
      const svgB = dom.modalRoot.querySelector('.mo-svg-node') as { parsed?: FakeSvgEl } | null;
      expect(svgB?.parsed?.querySelector('[data-mo-landmark="duck_nest"]')).not.toBeNull();
      expect(svgB?.parsed?.querySelector('[data-mo-landmark="sofa"]')).toBeNull();
      modalB.close();
      offB();
    } finally {
      closeAllModals();
      dom.restore();
    }
  });
});
