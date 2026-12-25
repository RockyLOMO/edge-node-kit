/**
 * 51 号概念宣传轮播（GameShowcase）与入口时钟背景单测。
 * 全程注入假定时器与假图片加载器，不真实等待 6 秒。
 */
import { describe, expect, it, vi } from 'vitest';
import { createGameShowcase, type ShowcaseImageLoadResult } from '../../../src/ui/entry/gameShowcase';
import type { ShowcaseItem } from '../../../src/ui/entry/showcaseConfig';
import { entryPhaseFromClock } from '../../../src/ui/entry/entryBackground';

class FakeClassList extends Set<string> {
  contains(token: string): boolean {
    return this.has(token);
  }
  remove(...tokens: string[]): void {
    for (const token of tokens) this.delete(token);
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.has(token);
    if (next) this.add(token);
    else this.delete(token);
    return next;
  }
}

class FakeDom {
  readonly listeners = new Map<string, Set<(e: unknown) => void>>();
  readonly attributes = new Map<string, string>();
  readonly children: FakeDom[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  parent: FakeDom | null = null;
  private _text = '';
  hidden = false;
  src = '';
  alt = '';
  decoding = '';

  constructor(readonly tagName: string) {}

  get textContent(): string {
    if (this.tagName === '#text') return this._text;
    return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text;
  }
  set textContent(v: string) {
    if (this.tagName !== '#text') this.children.length = 0;
    this._text = String(v ?? '');
  }

  set className(v: string) {
    this.classList.clear();
    for (const part of String(v).split(/\s+/).filter(Boolean)) this.classList.add(part);
  }
  get className(): string {
    return [...this.classList].join(' ');
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'src') this.src = String(v);
  }
  getAttribute(k: string): string | null {
    if (k === 'src') return this.src || null;
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }
  appendChild(child: FakeDom): FakeDom {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes: FakeDom[]): void {
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }
  remove(): void {
    if (this.parent) {
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
  }
  querySelector(sel: string): FakeDom | null {
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      if (this.classList.has(cls)) return this;
    }
    for (const c of this.children) {
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel: string): FakeDom[] {
    const out: FakeDom[] = [];
    const walk = (n: FakeDom) => {
      if (sel === 'img' && n.tagName === 'IMG') out.push(n);
      else if (sel === 'video' && n.tagName === 'VIDEO') out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
}

function setupFakeDocument() {
  const doc = {
    activeElement: null as FakeDom | null,
    hidden: false,
    createElement: (tag: string) => new FakeDom(tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new FakeDom(tag.toUpperCase()),
    createTextNode: (text: string) => {
      const n = new FakeDom('#text');
      n.textContent = text;
      return n;
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const win = {
    setTimeout,
    clearTimeout,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: () => ({ matches: false }),
  };
  (globalThis as unknown as { document: unknown }).document = doc;
  (globalThis as unknown as { window: unknown }).window = win;
  (globalThis as unknown as { Node: unknown }).Node = FakeDom;
  (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeDom;
  (globalThis as unknown as { SVGElement: unknown }).SVGElement = FakeDom;
  (globalThis as unknown as { SVGSVGElement: unknown }).SVGSVGElement = FakeDom;
  return { doc, win };
}

function makeItems(): ShowcaseItem[] {
  return ['home', 'town', 'shopping', 'money', 'pets', 'learning'].map((id, idx) => ({
    id: id as ShowcaseItem['id'],
    assetId: `entry.showcase.${id}`,
    path: `assets/entry/showcase/0${idx + 1}-${id}.webp`,
    enTitle: `Title ${idx + 1}`,
    zhTitle: `标题 ${idx + 1}`,
    enDescription: `Desc ${idx + 1}`,
    zhDescription: `说明 ${idx + 1}`,
    altEn: `Alt ${idx + 1}`,
    altZh: `替代 ${idx + 1}`,
    kind: 'concept',
    sort: idx + 1,
    url: `http://127.0.0.1:4179/xiaowang/assets/entry/showcase/0${idx + 1}-${id}.webp?v=v1`,
    version: 'v1',
  }));
}

function fakeClock() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    flushNext() {
      const entry = timers.entries().next();
      if (entry.done) return false;
      const [id, item] = entry.value;
      timers.delete(id);
      item.fn();
      return true;
    },
  };
}

describe('51 号：GameShowcase 轮播与生命周期', () => {
  it('T03/T05: 首图起步、6000ms 单定时器轮转 1→6→1、最多 2 个 img 层且无 video', async () => {
    setupFakeDocument();
    const clock = fakeClock();
    const loaded: string[] = [];
    const showcase = createGameShowcase(makeItems(), {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      reducedMotion: () => false,
      isHidden: () => false,
      loadImage: async (url) => {
        loaded.push(url);
        return { ok: true };
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const node = showcase.node as unknown as FakeDom;
    expect(showcase.state.currentIndex).toBe(0);
    expect(node.querySelectorAll('img')).toHaveLength(2);
    expect(node.querySelectorAll('video')).toHaveLength(0);
    // 52 号调整：移除「概念画面（非实机）」角标
    expect(node.querySelector('.showcase-concept-badge')).toBeNull();
    expect(clock.timers.size).toBe(1);

    for (let expected = 1; expected <= 6; expected++) {
      expect(clock.flushNext()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(showcase.state.currentIndex).toBe(expected % 6);
    }

    showcase.pause();
    expect(showcase.state.userPaused).toBe(true);
    expect(clock.timers.size).toBe(0);
    showcase.next();
    // 手动操作不擅自解除用户暂停
    expect(showcase.state.currentIndex).toBe(1);
    expect(showcase.state.userPaused).toBe(true);
    expect(clock.timers.size).toBe(0);

    showcase.resume();
    expect(showcase.state.userPaused).toBe(false);
    expect(clock.timers.size).toBe(1);

    showcase.dispose();
    expect(showcase.state.disposed).toBe(true);
    expect(clock.timers.size).toBe(0);
    expect(loaded.length).toBeGreaterThan(0);
  });

  it('T03: 页面隐藏暂停计时、恢复后重等 6s；reduced-motion 禁止自动轮播', async () => {
    setupFakeDocument();
    const clock = fakeClock();
    let hidden = false;
    let triggerVis: () => void = () => undefined;

    const showcase = createGameShowcase(makeItems(), {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      reducedMotion: () => false,
      isHidden: () => hidden,
      onVisibilityChange: (cb) => {
        triggerVis = cb;
        return () => undefined;
      },
      loadImage: async () => ({ ok: true }),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(clock.timers.size).toBe(1);

    hidden = true;
    triggerVis();
    expect(clock.timers.size).toBe(0);
    hidden = false;
    triggerVis();
    expect(clock.timers.size).toBe(1);
    expect(showcase.state.currentIndex).toBe(0);
    showcase.dispose();

    const rmClock = fakeClock();
    const rmShowcase = createGameShowcase(makeItems(), {
      setTimeout: rmClock.setTimeout,
      clearTimeout: rmClock.clearTimeout,
      reducedMotion: () => true,
      isHidden: () => false,
      loadImage: async () => ({ ok: true }),
    });
    await Promise.resolve();
    expect(rmClock.timers.size).toBe(0);
    rmShowcase.next();
    expect(rmShowcase.state.currentIndex).toBe(1);
    rmShowcase.dispose();
  });

  it('T04: 图片 404 / 超时最多重试 1 次且不无限请求；联网恢复可触发一次重试', async () => {
    setupFakeDocument();
    const clock = fakeClock();
    const requestedUrls: string[] = [];
    let triggerOnline: () => void = () => undefined;
    let fail = true;

    const showcase = createGameShowcase(makeItems(), {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      reducedMotion: () => false,
      isHidden: () => false,
      onOnline: (cb) => {
        triggerOnline = cb;
        return () => undefined;
      },
      loadImage: async (url): Promise<ShowcaseImageLoadResult> => {
        requestedUrls.push(url);
        return fail ? { ok: false, reason: 'error' } : { ok: true };
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(requestedUrls.filter((u) => u.includes('01-home'))).toHaveLength(1);
    expect(showcase.state.loadState).toBe('fallback');
    expect(clock.timers.size).toBe(0);

    // 恢复网络：第 1 张最多重试 1 次（成功后可顺带预取第 2 张）
    fail = false;
    triggerOnline();
    await Promise.resolve();
    await Promise.resolve();
    expect(requestedUrls.filter((u) => u.includes('01-home'))).toHaveLength(2);
    expect(showcase.state.loadState).toBe('ready');
    showcase.dispose();
  });

  it('T04: 并发上限不超过 2，退出后中止在途请求且旧回调无效', async () => {
    setupFakeDocument();
    const clock = fakeClock();
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<(r: ShowcaseImageLoadResult) => void> = [];

    const showcase = createGameShowcase(makeItems(), {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      reducedMotion: () => false,
      isHidden: () => false,
      loadImage: (_url, signal) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<ShowcaseImageLoadResult>((resolve) => {
          signal.addEventListener('abort', () => {
            inFlight -= 1;
            resolve({ ok: false, reason: 'aborted' });
          });
          resolvers.push((r) => {
            inFlight -= 1;
            resolve(r);
          });
        });
      },
    });

    showcase.goTo(1);
    showcase.goTo(2);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    showcase.dispose();
    // 离场后旧回调不再推进任何状态
    for (const r of resolvers) r({ ok: true });
    await Promise.resolve();
    expect(showcase.state.disposed).toBe(true);
    expect(clock.timers.size).toBe(0);
  });

  it('T11 (P1): 入口背景时段按统一纯时钟区分黎明、白天、黄昏与夜晚', () => {
    // UTC+8 北京时间：2026-12-11
    const at = (hhmm: string) => new Date(`2026-12-11T${hhmm}:00+08:00`).getTime();
    expect(entryPhaseFromClock(at('06:30'))).toBe('dawn');
    expect(entryPhaseFromClock(at('11:00'))).toBe('day');
    expect(entryPhaseFromClock(at('18:20'))).toBe('dusk');
    expect(entryPhaseFromClock(at('21:00'))).toBe('night');
    expect(entryPhaseFromClock(at('02:00'))).toBe('late_night');
  });
});
