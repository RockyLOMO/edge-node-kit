/**
 * 76 号 §2.1：全屏共享屏幕 FX 通道（星光、撒花、轻蒸汽等不隶属于世界坐标的庆祝效果）。
 *
 * 单轨与可见性硬约束：
 * - 粒子模拟与对象池 100% 由同一个 `PixiFxLayer` GPU 纹理对象池承担（不新建第二份粒子系统、不开第二个 WebGL 上下文）；
 * - 由于试衣间 / 工坊 / 美妆镜等全屏 DOM 面板（`.btq-bench` 等）完全不透明且覆盖世界 canvas，
 *   若把屏幕粒子画在世界 canvas 上会被面板盖在底下完全看不见（且重复触发世界 renderFrame 造成额外开销）。
 *   因此这里由唯一 `SceneScope` 可见 rAF 驱动 `PixiFxLayer.update(dtMs)`，并直接把池内预烘焙纹理 canvas `drawImage`
 *   到「位于所有 DOM 弹窗之上、`pointer-events:none`」的单个置顶 `<canvas>`（2D 硬件加速合成、零 readPixels、零逐帧位图重绘）；
 * - 严禁 Pixi ticker；无活动粒子立即隐藏并暂停 rAF；`motionOn()` 关闭立即清空隐藏。
 */
import { type Application } from 'pixi.js';
import { SceneScope } from '../../scope';
import { motionOn } from '../../feedback';
import { getSharedPixiApplication } from '../actor/actorPixiStage';
import { PixiFxLayer, type ConfettiEmitOptions, type FxParticleKind } from './pixiFxLayer';

interface SharedScreenFxState {
  readonly scope: SceneScope;
  readonly layer: PixiFxLayer;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  dpr: number;
  raf: { pause(): void; resume(): void; stop(): void } | null;
  observer: MutationObserver | null;
  appPromise: Promise<Application | null> | null;
  readonly tintCache: Map<string, HTMLCanvasElement>;
}

let state: SharedScreenFxState | null = null;

function ensureCanvas(s: SharedScreenFxState): HTMLCanvasElement {
  if (s.canvas?.isConnected && s.ctx) return s.canvas;
  const el = document.createElement('canvas');
  el.id = 'pixi-screen-fx-overlay';
  el.setAttribute('aria-hidden', 'true');
  Object.assign(el.style, {
    position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh',
    pointerEvents: 'none', zIndex: '2147483000', display: 'none',
  });
  document.body.appendChild(el);
  s.canvas = el;
  s.ctx = el.getContext('2d');
  resizeOverlay(s);
  return el;
}

function resizeOverlay(s: SharedScreenFxState): void {
  if (!s.canvas) return;
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
  s.dpr = dpr;
  const w = Math.max(1, Math.round((window.innerWidth || 1180) * dpr));
  const h = Math.max(1, Math.round((window.innerHeight || 820) * dpr));
  if (s.canvas.width !== w || s.canvas.height !== h) {
    s.canvas.width = w;
    s.canvas.height = h;
  }
}

function hexColor(tint: number): string {
  return `#${(tint & 0xffffff).toString(16).padStart(6, '0')}`;
}

function tintedCanvas(s: SharedScreenFxState, kind: FxParticleKind, tint: number): { canvas: HTMLCanvasElement | null; lw: number; lh: number } {
  const info = s.layer.textureInfo(kind);
  if (!info.canvas) return { canvas: null, lw: info.logicalWidth, lh: info.logicalHeight };
  if (!tint || tint === 0xffffff) return { canvas: info.canvas, lw: info.logicalWidth, lh: info.logicalHeight };
  const key = `${kind}:${tint & 0xffffff}`;
  let tc = s.tintCache.get(key);
  if (!tc) {
    const src = info.canvas;
    tc = document.createElement('canvas');
    tc.width = src.width || 128;
    tc.height = src.height || 128;
    const c = tc.getContext('2d');
    if (c) {
      c.drawImage(src, 0, 0, tc.width, tc.height);
      c.globalCompositeOperation = 'multiply';
      c.fillStyle = hexColor(tint);
      c.fillRect(0, 0, tc.width, tc.height);
      c.globalCompositeOperation = 'destination-in';
      c.drawImage(src, 0, 0, tc.width, tc.height);
      c.globalCompositeOperation = 'source-over';
    }
    if (s.tintCache.size > 160) s.tintCache.clear();
    s.tintCache.set(key, tc);
  }
  return { canvas: tc, lw: info.logicalWidth, lh: info.logicalHeight };
}

function present(s: SharedScreenFxState): void {
  if (typeof document === 'undefined') return;
  const el = ensureCanvas(s);
  const ctx = s.ctx;
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, el.width, el.height);
  if (s.layer.activeCount === 0 || !motionOn()) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
  s.layer.forEachActiveParticle((kind, x, y, sx, sy, rot, alpha, tint) => {
    if (alpha <= 0.01) return;
    const tex = tintedCanvas(s, kind, tint);
    if (!tex.canvas) return;
    const w = tex.lw * sx, h = tex.lh * sy;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.globalCompositeOperation = kind === 'glow' ? 'screen' : 'source-over';
    ctx.drawImage(tex.canvas, -w / 2, -h / 2, w, h);
    ctx.restore();
  });
  ctx.globalCompositeOperation = 'source-over';
}

function getState(): SharedScreenFxState {
  if (!state) {
    const scope = new SceneScope();
    const layer = new PixiFxLayer({ maxParticles: 720, label: 'pixi-screen-fx-layer' });
    const s: SharedScreenFxState = {
      scope, layer, canvas: null, ctx: null, dpr: 1,
      raf: null, observer: null, appPromise: null, tintCache: new Map(),
    };
    const raf = scope.raf((dtMs) => {
      layer.update(dtMs);
      present(s);
      if (layer.activeCount === 0) raf.pause();
    }, { pauseWhenHidden: true, pauseWhenOverlay: false });
    raf.pause();
    s.raf = raf;
    scope.listen(window, 'resize', () => { resizeOverlay(s); if (layer.activeCount > 0) present(s); });

    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      s.observer = new MutationObserver(() => { if (!motionOn()) { layer.clear(); present(s); } });
      s.observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
      scope.own(() => s.observer?.disconnect());
    }
    scope.own(() => { if (s.canvas) s.canvas.remove(); s.canvas = null; s.ctx = null; layer.dispose(); });
    state = s;
  }
  return state;
}

function ensureApp(): Promise<Application | null> {
  const s = getState();
  s.appPromise ??= getSharedPixiApplication().then(({ app }) => {
    app.ticker.stop();
    if (s.layer.activeCount > 0) s.raf?.resume();
    return app;
  }).catch(() => {
    s.appPromise = null;
    return null;
  });
  return s.appPromise;
}

/** 兼容导出：旧宿主切换不再搬动共享 WebGL canvas（世界渲染由 PixiWorldRenderer 独占） */
export function syncScreenFxCanvasHost(): void {
  if (state) resizeOverlay(state);
}

export function notifyWorldCanvasOwnership(_delta: 1 | -1, _renderWorldFrame?: () => void): void {
  // 计数仅保留调用兼容：屏幕粒子已走独立置顶画布，绝不再抢占或重复驱动世界 canvas
}

/** 屏幕 client 坐标即屏幕 FX 逻辑坐标（CSS 像素） */
export function clientToScreenFxPoint(clientX: number, clientY: number): { x: number; y: number } {
  return { x: clientX, y: clientY };
}

export const sharedScreenFx = {
  /** 屏幕/client 坐标绽放星光（替代 feedback.ts burst / celebrate） */
  burstAtClient(clientX: number, clientY: number, opts: { count?: number; kinds?: Array<'star' | 'heart' | 'confetti' | 'petal' | 'glow'> } = {}): number {
    const p = clientToScreenFxPoint(clientX, clientY);
    void ensureApp();
    const s = getState();
    const n = s.layer.emitBurst(p, { count: opts.count, kinds: opts.kinds });
    if (s.layer.activeCount > 0) s.raf?.resume();
    return n;
  },

  /** 屏幕/client 坐标撒花 */
  confettiAtClient(clientX: number, clientY: number, opts: ConfettiEmitOptions = {}): string | null {
    const p = clientToScreenFxPoint(clientX, clientY);
    void ensureApp();
    const s = getState();
    const token = s.layer.emitConfetti(p, opts);
    if (s.layer.activeCount > 0) s.raf?.resume();
    return token;
  },

  /** 屏幕/client 坐标轻蒸汽（熨烫 / 热水 / 工坊） */
  steamAtClient(clientX: number, clientY: number, count = 3, scale = 0.8): number {
    const p = clientToScreenFxPoint(clientX, clientY);
    void ensureApp();
    const s = getState();
    for (let i = 0; i < Math.max(1, Math.min(10, count)); i += 1) {
      s.layer.emitSteam(p.x + (i - (count - 1) / 2) * 12, p.y, { scale, color: 0xffffff });
    }
    if (s.layer.activeCount > 0) s.raf?.resume();
    return count;
  },

  /** 屏幕/client 坐标绽放变身星光（试衣帘拉开瞬间专用） */
  transformBurstAtClient(clientX: number, clientY: number): number {
    const p = clientToScreenFxPoint(clientX, clientY);
    void ensureApp();
    const s = getState();
    s.layer.emitTransformBurst(p.x, p.y);
    if (s.layer.activeCount > 0) s.raf?.resume();
    return s.layer.activeCount;
  },

  /** 清除指定 tag 或全部屏幕粒子 */
  clear(tag?: string): void {
    const s = getState();
    if (tag) s.layer.clearTag(tag);
    else s.layer.clear();
    present(s);
  },

  clearEventIds(): void {
    getState().layer.resetEventIds();
  },

  /** 共享 PixiFxLayer（供自检与场景内部直接读取统计；直接 emit 时自动唤醒呈现 rAF） */
  get layer(): PixiFxLayer {
    const s = getState();
    if (s.layer.activeCount > 0) s.raf?.resume();
    return s.layer;
  },

  /** 预热共享 Application（单 WebGL 上下文仍唯一共享） */
  preload(): Promise<Application | null> {
    return ensureApp();
  },
};
