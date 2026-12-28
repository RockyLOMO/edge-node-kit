import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  buildCameraSavePayload,
  CAMERA_MAX_STICKERS,
  clampCameraStickers,
  createPhoneCameraBooth,
  isSolidUnusableFrame,
  polaroidPhotoRect,
  sanitizePhotoCaption,
} from '../../../src/activities/phone/cameraBooth';
import { DEFAULT_APPEARANCE, DEFAULT_OUTFIT } from '../../../src/core/save/default';
import type { Game } from '../../../src/game';

function installFakeDom() {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevNav = (globalThis as Record<string, unknown>).navigator;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  class FakeNode {}
  const makeEl = (tag: string): Record<string, unknown> => {
    const attrs = new Map<string, string>();
    const el = Object.assign(new FakeNode(), {
      tagName: tag.toUpperCase(),
      dataset: {} as Record<string, string>,
      style: {},
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      children: [] as unknown[],
      appendChild(c: unknown) { (this.children as unknown[]).push(c); return c; },
      removeChild(c: unknown) {
        const arr = this.children as unknown[];
        const idx = arr.indexOf(c);
        if (idx >= 0) arr.splice(idx, 1);
        return c;
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      append(...nodes: unknown[]) { (this.children as unknown[]).push(...nodes); },
      replaceChildren(...nodes: unknown[]) { this.children = [...nodes]; },
      getContext: () => null,
      play: () => Promise.resolve(),
      pause: vi.fn(),
      getBoundingClientRect: () => ({ width: 380, height: 280, left: 0, top: 0, right: 380, bottom: 280 }),
      set srcObject(_v: unknown) { /* noop */ },
    }) as unknown as Record<string, unknown>;
    // Object.assign 会把字面量 getter 提前求值成静态 undefined，必须用 defineProperty 保留 firstChild 动态 getter（dom.clear/mount 依赖它）
    Object.defineProperty(el, 'firstChild', { get() { return (this.children as unknown[])[0] ?? null; }, configurable: true });
    return el;
  };
  const doc = {
    hidden: false,
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createTextNode: (t: string) => Object.assign(new FakeNode(), { nodeType: 3, textContent: t }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const win = {
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
  };
  Object.defineProperty(globalThis, 'Node', { value: FakeNode, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
  return {
    setMedia(mediaDevices: unknown) {
      Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices }, configurable: true });
    },
    restore() {
      Object.defineProperty(globalThis, 'Node', { value: prevNode, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
      Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: prevWin, configurable: true });
    },
  };
}

function mockGame(extraAppearance: Record<string, unknown> = {}): Game {
  return {
    s: {
      profile: {
        nickname: '苏小莓',
        appearance: { ...DEFAULT_APPEARANCE, ...extraAppearance },
        outfit: { ...DEFAULT_OUTFIT },
      },
      settings: { languageMode: 'en-zh' },
      progress: { stickers: ['star_1'] },
    },
    content: {
      raw: {
        scenes: {
          photoBackgrounds: [
            { id: 'castle', name: '梦幻城堡', assetId: 'bg.castle' },
            { id: 'garden', name: '秘密花园', assetId: 'bg.garden' },
          ],
          stickers: [{ id: 'star_1', name: '星星贴纸', category: 'basic', unlock: 'starter' }],
        },
        items: [],
      },
      item: () => undefined,
      petDef: () => undefined,
    },
    audio: {
      click: vi.fn(),
      camera: vi.fn(),
      sparkle: vi.fn(),
    },
    do: vi.fn().mockResolvedValue(true),
  } as unknown as Game;
}

describe('Star Phone camera booth', () => {
  let fakeDom: ReturnType<typeof installFakeDom> | null = null;

  afterEach(() => {
    fakeDom?.restore();
    fakeDom = null;
    vi.restoreAllMocks();
  });

  it('sanitizes caption against control chars/HTML tags and clamps to 24 chars', () => {
    expect(sanitizePhotoCaption('  <script>Hello\u0000World!</script>1234567890  ')).toBe('scriptHelloWorld!/script');
    expect(sanitizePhotoCaption('<>', 'Starry Town')).toBe('Starry Town');
  });

  it('clamps stickers count to 8 and coordinates/size within server whitelist', () => {
    const raw = Array.from({ length: 12 }, (_, i) => ({
      id: `emoji:star`,
      x: i === 0 ? -0.5 : 1.5,
      y: i === 0 ? Number.NaN : 0.5,
      size: i === 0 ? 4 : 999,
    }));
    const clamped = clampCameraStickers(raw);
    expect(clamped).toHaveLength(CAMERA_MAX_STICKERS);
    expect(clamped[0]).toEqual({ id: 'emoji:star', x: 0.08, y: 0.5, size: 24 });
    expect(clamped[1]).toEqual({ id: 'emoji:star', x: 0.92, y: 0.5, size: 160 });
  });

  it('builds strict savePhoto payload without extra appearance keys like styling', () => {
    const game = mockGame({ styling: { bangs: 'straight' } });
    const payload = buildCameraSavePayload(game, {
      background: 'invalid_bg',
      caption: 'My <Selfie>',
      stickers: Array.from({ length: 10 }, () => ({ id: 'emoji:heart', x: 0.4, y: 0.5, size: 80 })),
    });
    expect(payload.sceneId).toBe('phone');
    expect(payload.background).toBe('castle');
    expect(Object.keys(payload.look.appearance).sort()).toEqual(['bodyType', 'eyes', 'skin']);
    expect('styling' in payload.look.appearance).toBe(false);
    expect(payload.subjectName).toBe('My Selfie');
    expect(payload.stickers).toHaveLength(8);
    expect(payload.svg.startsWith('<svg')).toBe(true);
    expect(payload.svg.includes('data:image/')).toBe(false);
  });

  it('falls back to avatar mode gracefully when mediaDevices is missing or denied', async () => {
    fakeDom = installFakeDom();
    fakeDom.setMedia(undefined);
    const booth = createPhoneCameraBooth(mockGame(), { onSaved: vi.fn(), onOpenAlbum: vi.fn() });
    expect(booth.getMode()).toBe('avatar');
    expect(booth.el.dataset.spCamMode).toBe('avatar');
    booth.dispose();
  });

  it('stops all active MediaStreamTracks on dispose()', async () => {
    fakeDom = installFakeDom();
    const stopSpy = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: stopSpy }, { stop: stopSpy }] } as unknown as MediaStream;
    fakeDom.setMedia({ getUserMedia: vi.fn().mockResolvedValue(fakeStream) });
    const booth = createPhoneCameraBooth(mockGame(), { onSaved: vi.fn(), onOpenAlbum: vi.fn() });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    booth.dispose();
    expect(stopSpy).toHaveBeenCalledTimes(2);
  });

  it('detects solid YUV-zero green and black placeholder frames without flagging real textured frames', () => {
    expect(isSolidUnusableFrame([0, 128, 0], 2)).toBe(true);
    expect(isSolidUnusableFrame([0, 135, 0], 6)).toBe(true);
    expect(isSolidUnusableFrame([0, 0, 0], 1)).toBe(true);
    expect(isSolidUnusableFrame([160, 118, 104], 45)).toBe(false);
    expect(isSolidUnusableFrame([110, 160, 95], 50)).toBe(false);
  });

  it('sizes polaroid photo area to span most of the preview width and area', () => {
    const r = polaroidPhotoRect(400, 280);
    expect(r.w).toBeGreaterThanOrEqual(400 * 0.88);
    expect((r.w * r.h) / (400 * 280)).toBeGreaterThan(0.62);
    expect(r.y + r.h).toBeLessThan(280);
  });

  const walkEls = (el: unknown, seen = new Set<unknown>()): Array<Record<string, unknown>> => {
    if (seen.has(el)) return [];
    seen.add(el);
    const out: Array<Record<string, unknown>> = [el as Record<string, unknown>];
    const kids = (el as { children?: unknown[] }).children ?? [];
    for (const k of kids) out.push(...walkEls(k, seen));
    return out;
  };

  const makeLiveStream = (stopSpy = vi.fn()) => {
    const track = {
      readyState: 'live',
      stop: (...args: unknown[]) => { (track as { readyState: string }).readyState = 'ended'; stopSpy(...args); },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const stream = {
      getTracks: () => [track],
      getVideoTracks: () => [track],
    };
    return { stream: stream as unknown as MediaStream, track, stopSpy };
  };

  it('attaches <video> into DOM and requests camera without forcing square 640x640 constraints', async () => {
    fakeDom = installFakeDom();
    const { stream } = makeLiveStream();
    const gum = vi.fn().mockResolvedValue(stream);
    fakeDom.setMedia({ getUserMedia: gum });
    const booth = createPhoneCameraBooth(mockGame(), { onSaved: vi.fn(), onOpenAlbum: vi.fn() });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(gum).toHaveBeenCalledTimes(1);
    const constraints = gum.mock.calls[0][0] as { video: Record<string, unknown> };
    expect(constraints.video.width).toBeUndefined();
    expect(constraints.video.height).toBeUndefined();
    expect(booth.getMode()).toBe('camera');
    const videos = walkEls(booth.el).filter((el) => el.tagName === 'VIDEO');
    expect(videos.length).toBe(1);
    booth.dispose();
  });

  it('cancels an in-flight getUserMedia cleanly when user switches to Avatar before stream resolves', async () => {
    fakeDom = installFakeDom();
    let resolveMedia: (s: MediaStream) => void = () => undefined;
    const gum = vi.fn(() => new Promise<MediaStream>((res) => { resolveMedia = res; }));
    fakeDom.setMedia({ getUserMedia: gum });
    const booth = createPhoneCameraBooth(mockGame(), { onSaved: vi.fn(), onOpenAlbum: vi.fn() });
    const avatarBtn = walkEls(booth.el).find((el) => typeof el.getAttribute === 'function' && (el.getAttribute as (k: string) => string | null)('data-sp-cam-avatar') === 'true');
    expect(avatarBtn).toBeTruthy();
    const addCalls = (avatarBtn!.addEventListener as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const clickHandler = addCalls.find((c) => c[0] === 'click')?.[1] as (() => void) | undefined;
    expect(clickHandler).toBeTruthy();
    clickHandler!();
    const { stream, stopSpy } = makeLiveStream();
    resolveMedia(stream);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(booth.getMode()).toBe('avatar');
    expect(booth.el.dataset.spCamMode).toBe('avatar');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    booth.dispose();
  });
});
